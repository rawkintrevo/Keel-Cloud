import {randomUUID} from "node:crypto";
import {GoogleAuth, Impersonated} from "google-auth-library";
import type {
  ApprovedHubSpec,
  OwnedHubResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
  ProviderProvisioningProgress,
} from "@keel-cloud/contracts";
import {CONFIG} from "../config.js";
import {mapProviderState} from "../domain/lifecycle.js";
import type {ComputeProvider, ProvisioningProgressHandler} from "./provider.js";
import * as logger from "firebase-functions/logger";

interface ComputeOperation {
  name?: string;
  status?: string;
  error?: {errors?: Array<{message?: string}>};
}

interface ComputeInstance {
  id?: string;
  status?: string;
  labels?: Record<string, string>;
  deletionProtection?: boolean;
}

interface ComputeAddress {
  address?: string;
  description?: string;
}

interface ComputeDisk {
  labels?: Record<string, string>;
}

export class ComputeEngineProvider implements ComputeProvider {
  private readonly auth = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]});

  async provision(spec: ApprovedHubSpec, requestId: string, onProgress?: ProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedHubResource}> {
    const labels = {
      "keel-cloud-managed": "true",
      "keel-cloud-workspace": spec.workspaceId,
      "keel-cloud-hub": spec.hubId,
    };
    const resource: OwnedHubResource = {
      hubId: spec.hubId,
      workspaceId: spec.workspaceId,
      provider: "compute-engine",
      projectId: spec.projectId,
      zone: spec.zone,
      region: spec.region,
      instanceName: `keel-${spec.hubId}`,
      diskName: `keel-disk-${spec.hubId}`,
      addressName: `keel-ip-${spec.hubId}`,
      canonicalUrl: spec.canonicalUrl,
      labels,
    };
    resource.staticIp = await this.createRegionalAddress(resource, requestId);
    await reportProgress(onProgress, "address_reserved", resource);
    await this.createDisk(resource, spec, randomUUID());
    await reportProgress(onProgress, "disk_created", resource);
    await this.createInstance(resource, spec, randomUUID());
    const observed = await this.observe(resource);
    assertOwnedInstance(resource, observed);
    resource.instanceNumericId = observed.instanceNumericId;
    await reportProgress(onProgress, "instance_created", resource);
    let stopped = observed;
    if (observed.observedState !== "stopped") {
      const stopOperation = await this.instanceAction(resource, "stop", randomUUID());
      await this.waitForOperationRef(stopOperation.ref);
      stopped = await this.observe(resource);
    }
    assertOwnedInstance(resource, stopped);
    await reportProgress(onProgress, "stopped", resource);
    return {operation: {ref: {provider: "compute-engine", operationId: randomUUID(), zone: resource.zone, projectId: resource.projectId}, status: "done"}, resource};
  }

  async start(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation> {
    return this.instanceAction(resource, "start", requestId);
  }

  async stop(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation> {
    return this.instanceAction(resource, "stop", requestId);
  }

  async observe(resource: OwnedHubResource): Promise<ProviderObservation> {
    let instance: ComputeInstance;
    try {
      instance = await this.request<ComputeInstance>(
        `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}`,
        "GET",
      );
    } catch (error) {
      if (isNotFound(error)) return {observedState: "missing", rawStatus: "NOT_FOUND", ready: false, healthMessage: "Managed VM was not found."};
      throw error;
    }
    if (instance.labels?.["keel-cloud-managed"] !== "true" || instance.labels["keel-cloud-hub"] !== resource.hubId || instance.labels["keel-cloud-workspace"] !== resource.workspaceId) {
      return {observedState: "error", rawStatus: "OWNERSHIP_MISMATCH", ready: false, healthMessage: "Compute Engine ownership labels do not match."};
    }
    return {
      observedState: mapProviderState(instance.status ?? "UNKNOWN"),
      rawStatus: instance.status ?? "UNKNOWN",
      instanceNumericId: instance.id,
      ready: mapProviderState(instance.status ?? "UNKNOWN") === "running",
    };
  }

  async getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}> {
    const projectId = ref.projectId ?? CONFIG.projectId;
    const url = ref.zone ?
      `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/zones/${encodeURIComponent(ref.zone)}/operations/${encodeURIComponent(ref.operationId)}` :
      `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/global/operations/${encodeURIComponent(ref.operationId)}`;
    const operation = await this.request<ComputeOperation>(url, "GET");
    if (operation.status === "DONE" && operation.error?.errors?.length) return {status: "error", error: "Compute Engine reported an operation error."};
    return {status: operation.status === "DONE" ? "done" : "pending"};
  }

  private async instanceAction(resource: OwnedHubResource, action: "start" | "stop", requestId: string): Promise<ProviderOperation> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}/${action}?requestId=${encodeURIComponent(requestId)}`;
    const operation = await this.request<ComputeOperation>(url, "POST");
    return {ref: {provider: "compute-engine", operationId: operationName(operation), zone: resource.zone, projectId: resource.projectId}, status: operation.status === "DONE" ? "done" : "pending"};
  }

  private async createRegionalAddress(resource: OwnedHubResource, requestId: string): Promise<string> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/regions/${encodeURIComponent(resource.region)}/addresses?requestId=${encodeURIComponent(requestId)}`;
    try {
      const operation = await this.request<ComputeOperation>(url, "POST", {name: resource.addressName, description: "Keel Cloud managed static address"});
      await this.waitForOperation(operation, resource.projectId, resource.region, "regional");
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.request<ComputeAddress>(
        `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/regions/${encodeURIComponent(resource.region)}/addresses/${encodeURIComponent(resource.addressName ?? "")}`,
        "GET",
      );
      if (existing.description !== "Keel Cloud managed static address") {
        throw new Error("An existing static address with the managed name is not owned by this Hub.");
      }
    }
    const address = await this.request<ComputeAddress>(
      `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/regions/${encodeURIComponent(resource.region)}/addresses/${encodeURIComponent(resource.addressName ?? "")}`,
      "GET",
    );
    if (!address.address) throw new Error("Compute Engine did not return a static address.");
    if (address.description && address.description !== "Keel Cloud managed static address") throw new Error("An existing static address with the managed name is not owned by Keel Cloud.");
    return address.address;
  }

  private async createDisk(resource: OwnedHubResource, spec: ApprovedHubSpec, requestId: string): Promise<void> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/disks?requestId=${encodeURIComponent(requestId)}`;
    try {
      const operation = await this.request<ComputeOperation>(url, "POST", {
        name: resource.diskName,
        type: `zones/${spec.zone}/diskTypes/pd-balanced`,
        sizeGb: "30",
        labels: resource.labels,
      });
      await this.waitForOperation(operation, resource.projectId, resource.zone, "zonal");
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.request<ComputeDisk>(
        `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/disks/${encodeURIComponent(resource.diskName ?? "")}`,
        "GET",
      );
      if (existing.labels?.["keel-cloud-managed"] !== "true" || existing.labels["keel-cloud-hub"] !== resource.hubId || existing.labels["keel-cloud-workspace"] !== resource.workspaceId) {
        throw new Error("An existing disk with the managed name does not belong to this Hub.");
      }
    }
  }

  private async createInstance(resource: OwnedHubResource, spec: ApprovedHubSpec, requestId: string): Promise<void> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances?requestId=${encodeURIComponent(requestId)}`;
    let operation: ComputeOperation = {status: "DONE"};
    try {
      operation = await this.request<ComputeOperation>(url, "POST", {
        name: resource.instanceName,
        machineType: `zones/${spec.zone}/machineTypes/${spec.presetId}`,
        labels: resource.labels,
        tags: {items: ["keel-hub"]},
        deletionProtection: true,
        serviceAccounts: [],
        disks: [
          {boot: true, autoDelete: true, initializeParams: {sourceImage: spec.image, diskSizeGb: "20"}},
          {boot: false, autoDelete: false, deviceName: "keel-data", source: `zones/${spec.zone}/disks/${resource.diskName}`},
        ],
        networkInterfaces: [{
          network: `global/networks/${spec.network}`,
          subnetwork: spec.subnetwork?.includes("/") ? spec.subnetwork : `regions/${spec.region}/subnetworks/${spec.subnetwork}`,
          accessConfigs: [{name: "External NAT", type: "ONE_TO_ONE_NAT", natIP: resource.staticIp}],
        }],
        metadata: {items: [
          {key: "startup-script", value: startupScript(spec, resource.diskName ?? "")},
        ]},
      });
      await this.waitForOperation(operation, resource.projectId, resource.zone, "zonal");
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.request<ComputeInstance>(
        `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}`,
        "GET",
      );
      if (existing.labels?.["keel-cloud-managed"] !== "true" || existing.labels["keel-cloud-hub"] !== resource.hubId || existing.labels["keel-cloud-workspace"] !== resource.workspaceId) {
        throw new Error("An existing VM with the managed name does not belong to this Hub.");
      }
    }
  }

  private async waitForOperation(operation: ComputeOperation, projectId: string, scope: string, scopeType: "zonal" | "regional"): Promise<void> {
    if (!operation.name || operation.status === "DONE") return;
    const operationId = operation.name.split("/").pop();
    if (!operationId) throw new Error("Compute Engine returned an invalid operation reference.");
    const endpoint = scopeType === "zonal" ? "zones" : "regions";
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/${endpoint}/${encodeURIComponent(scope)}/operations/${encodeURIComponent(operationId)}`;
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const current = await this.request<ComputeOperation>(url, "GET");
      if (current.status === "DONE") {
        if (current.error?.errors?.length) throw new Error("Compute Engine provisioning operation failed.");
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new Error("Compute Engine provisioning operation did not finish within the bounded worker step.");
  }

  private async waitForOperationRef(ref: ProviderOperationRef): Promise<void> {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const status = await this.getOperation(ref);
      if (status.status === "error") throw new Error(status.error ?? "Compute Engine operation failed.");
      if (status.status === "done") return;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
    throw new Error("Compute Engine lifecycle operation did not finish within the bounded worker step.");
  }

  private async request<T>(url: string, method: "GET" | "POST", data?: unknown): Promise<T> {
    const sourceClient = await this.auth.getClient();
    const client = CONFIG.provisioningServiceAccount ? new Impersonated({
      sourceClient,
      targetPrincipal: CONFIG.provisioningServiceAccount,
      targetScopes: ["https://www.googleapis.com/auth/cloud-platform"],
      lifetime: 900,
    }) : sourceClient;
    try {
      const response = await client.request<T>({url, method, data});
      return response.data;
    } catch (error) {
      const details = error as {code?: string | number; message?: string; response?: {status?: number; data?: unknown}};
      const responseData = details.response?.data as {error?: {message?: string}} | undefined;
      logger.error("Compute Engine API request failed", {
        event: "keel.compute_api_request",
        method,
        url,
        status: details.response?.status,
        code: details.code,
        message: responseData?.error?.message ?? details.message,
        responseData: details.response?.data,
      });
      throw error;
    }
  }
}

async function reportProgress(onProgress: ProvisioningProgressHandler | undefined, step: ProviderProvisioningProgress["step"], resource: OwnedHubResource): Promise<void> {
  if (!onProgress) return;
  await onProgress({step, resource: {...resource, provisioningStep: step}});
}

export function startupScript(spec: ApprovedHubSpec, diskName: string): string {
  return `#!/usr/bin/env bash
set -euo pipefail
DATA_DIR=/var/lib/keel-hub
DATA_DEVICE=""
MARKER="$DATA_DIR/.keel-cloud-installed-${CONFIG.hubRelease}"
if ! id keel >/dev/null 2>&1; then useradd --system --home-dir "$DATA_DIR" --no-create-home keel; fi
for attempt in $(seq 1 60); do
  for candidate in "/dev/disk/by-id/google-${diskName}" /dev/disk/by-id/google-keel-data /dev/disk/by-id/google-persistent-disk-1; do
    if [ -b "$candidate" ] && [ "$(readlink -f "$candidate")" != "$(findmnt -no SOURCE /)" ]; then DATA_DEVICE="$candidate"; break 2; fi
  done
  sleep 2
done
if [ -z "$DATA_DEVICE" ]; then echo "Keel data disk is missing; refusing to start with a blank data directory." >&2; exit 1; fi
if ! blkid "$DATA_DEVICE" >/dev/null 2>&1; then mkfs.ext4 -F "$DATA_DEVICE"; fi
install -d "$DATA_DIR"
DATA_UUID=$(blkid -s UUID -o value "$DATA_DEVICE")
grep -q " $DATA_DIR ext4 " /etc/fstab || echo "UUID=$DATA_UUID $DATA_DIR ext4 defaults 0 2" >> /etc/fstab
if ! mountpoint -q "$DATA_DIR"; then mount "$DATA_DEVICE" "$DATA_DIR"; fi
chown -R keel:keel "$DATA_DIR"
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  apt-get update
  apt-get install -y ca-certificates curl
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y nodejs
fi
if [ ! -f "$MARKER" ]; then
  npm install --global --ignore-scripts "keel-agent@${CONFIG.hubRelease}"
  touch "$MARKER"
fi
loginctl enable-linger keel
HUB_STATUS_JSON="$(runuser -u keel -- env HOME="$DATA_DIR" keel hub status --json 2>/dev/null || true)"
if ! printf '%s' "$HUB_STATUS_JSON" | grep -Eq '"installed"[[:space:]]*:[[:space:]]*true'; then
  runuser -u keel -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="/run/user/$(id -u keel)" keel hub install --https=off --allow-registration=true --public-url "${spec.canonicalUrl}" --data-dir "$DATA_DIR"
fi
cat > /etc/keel-cloud-https.json <<'KEEL_CLOUD_HTTPS_CONFIG'
{"publicUrl":"${spec.canonicalUrl}","upstream":"http://127.0.0.1:8790","serviceName":"pi-device-hub"}
KEEL_CLOUD_HTTPS_CONFIG
cat > /usr/local/sbin/keel-cloud-https-retry <<'KEEL_CLOUD_HTTPS_RETRY'
#!/usr/bin/env bash
set -u
CONFIG_FILE=/etc/keel-cloud-https.json
GATEWAY_CONFIG=/etc/pi-device-hub-https/gateway.json
while [ ! -s "$GATEWAY_CONFIG" ]; do
  NODE_BIN="$(command -v node || true)"
  GLOBAL_NODE_ROOT="$(npm root --global 2>/dev/null || true)"
  INSTALLER="$GLOBAL_NODE_ROOT/keel-agent/bin/hub-https-install.mjs"
  if [ -n "$NODE_BIN" ] && [ -f "$INSTALLER" ] && "$NODE_BIN" "$INSTALLER" --apply "$CONFIG_FILE"; then
    exit 0
  fi
  sleep 120
done
KEEL_CLOUD_HTTPS_RETRY
chmod 0755 /usr/local/sbin/keel-cloud-https-retry
cat > /etc/systemd/system/keel-cloud-https-setup.service <<'KEEL_CLOUD_HTTPS_UNIT'
[Unit]
Description=Retry Keel Cloud managed HTTPS setup until DNS and ACME are ready
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/keel-cloud-https-retry
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
KEEL_CLOUD_HTTPS_UNIT
systemctl daemon-reload
systemctl enable keel-cloud-https-setup.service
systemctl start --no-block keel-cloud-https-setup.service
cat > /usr/local/sbin/keel-cloud-orderly-stop <<'KEEL_CLOUD_ORDERLY_STOP'
#!/usr/bin/env bash
set -u
DATA_DIR=/var/lib/keel-hub
if ! id keel >/dev/null 2>&1 || ! command -v keel >/dev/null 2>&1; then
  sync
  exit 0
fi
RUNTIME_DIR="/run/user/$(id -u keel)"
if timeout 30s runuser -u keel -- env HOME="$DATA_DIR" XDG_RUNTIME_DIR="$RUNTIME_DIR" keel hub stop; then
  logger -t keel-cloud "Keel Hub orderly stop completed; remote agents are not claimed to be drained."
else
  logger -t keel-cloud "Keel Hub stop did not complete before the guest shutdown deadline; remote agents are not claimed to be drained."
fi
sync
KEEL_CLOUD_ORDERLY_STOP
chmod 0755 /usr/local/sbin/keel-cloud-orderly-stop
cat > /etc/systemd/system/keel-cloud-hub-guard.service <<KEEL_CLOUD_HUB_GUARD_UNIT
[Unit]
Description=Keep the Keel Hub orderly during guest shutdown
After=network-online.target user@$(id -u keel).service
Wants=network-online.target
Before=shutdown.target reboot.target halt.target

[Service]
Type=oneshot
ExecStart=/bin/true
ExecStop=/usr/local/sbin/keel-cloud-orderly-stop
TimeoutStopSec=35s
RemainAfterExit=yes

[Install]
WantedBy=multi-user.target
KEEL_CLOUD_HUB_GUARD_UNIT
systemctl daemon-reload
systemctl disable keel-cloud-orderly-shutdown.service >/dev/null 2>&1 || true
systemctl enable keel-cloud-hub-guard.service
systemctl start keel-cloud-hub-guard.service
`;
}

function assertOwnedInstance(resource: OwnedHubResource, observation: ProviderObservation): void {
  if (observation.observedState === "error" || observation.observedState === "missing") {
    throw new Error(observation.healthMessage ?? "Compute Engine ownership could not be verified.");
  }
  if (!observation.instanceNumericId) throw new Error("Compute Engine did not return a numeric instance identity.");
  if (resource.instanceNumericId && observation.instanceNumericId && resource.instanceNumericId !== observation.instanceNumericId) {
    throw new Error("Compute Engine numeric instance identity changed unexpectedly.");
  }
}

function operationName(operation: ComputeOperation): string {
  const operationId = operation.name?.split("/").pop();
  if (!operationId) throw new Error("Compute Engine did not return a provider operation reference.");
  return operationId;
}

function isNotFound(error: unknown): boolean {
  const candidate = error as {response?: {status?: number}; code?: number};
  return candidate.response?.status === 404 || candidate.code === 404;
}

function isAlreadyExists(error: unknown): boolean {
  const candidate = error as {response?: {status?: number}; code?: number};
  return candidate.response?.status === 409 || candidate.code === 409;
}
