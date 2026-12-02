import {GoogleAuth, Impersonated} from "google-auth-library";
import {createHash} from "node:crypto";
import type {
  ApprovedMachineSpec,
  OwnedMachineResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
} from "@keel-cloud/contracts";
import {CONFIG} from "../config.js";
import {mapProviderState} from "../domain/lifecycle.js";
import type {MachineProvider, MachineProvisioningProgressHandler} from "./machine-provider.js";
import * as logger from "firebase-functions/logger";

interface ComputeOperation {name?: string; status?: string; error?: {errors?: Array<{message?: string}>};}
interface ComputeInstance {id?: string; status?: string; labels?: Record<string, string>;}
interface ComputeDisk {labels?: Record<string, string>;}

export function machineInstanceRequestId(requestId: string): string {
  const hash = createHash("sha256").update(`${requestId}-instance`).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

export class MachineComputeEngineProvider implements MachineProvider {
  private readonly auth = new GoogleAuth({scopes: ["https://www.googleapis.com/auth/cloud-platform"]});

  async provision(spec: ApprovedMachineSpec, requestId: string, onProgress?: MachineProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedMachineResource}> {
    const labels = {
      "keel-cloud-managed": "true",
      "keel-cloud-resource": "machine",
      "keel-cloud-workspace": spec.workspaceId,
      "keel-cloud-hub": spec.hubId,
      "keel-cloud-machine": spec.machineId,
    };
    const resource: OwnedMachineResource = {
      machineId: spec.machineId,
      workspaceId: spec.workspaceId,
      hubId: spec.hubId,
      provider: "compute-engine",
      projectId: spec.projectId,
      zone: spec.zone,
      region: spec.region,
      instanceName: `keel-machine-${spec.machineId}`,
      bootDiskName: `keel-machine-boot-${spec.machineId}`,
      dataDiskName: `keel-machine-data-${spec.machineId}`,
      canonicalUrl: "http://127.0.0.1:8787",
      labels,
    };
    await this.createDataDisk(resource, spec, requestId);
    await reportProgress(onProgress, "data_disk_created", resource);
    // GCE deduplicates request IDs across API methods, including disks.insert.
    await this.createInstance(resource, spec, machineInstanceRequestId(requestId));
    const observation = await this.observe(resource);
    assertOwned(resource, observation);
    resource.instanceNumericId = observation.instanceNumericId;
    await reportProgress(onProgress, "instance_created", resource);
    if (observation.observedState !== "stopped") {
      const stopId = createHash("sha256").update(`${requestId}-stop`).digest("hex");
      const stopRequestId = `${stopId.slice(0, 8)}-${stopId.slice(8, 12)}-4${stopId.slice(13, 16)}-a${stopId.slice(17, 20)}-${stopId.slice(20, 32)}`;
      const stopOperation = await this.instanceAction(resource, "stop", stopRequestId);
      await this.waitForOperationRef(stopOperation.ref);
    }
    const stopped = await this.observe(resource);
    assertOwned(resource, stopped);
    await reportProgress(onProgress, "stopped", resource);
    return {operation: {ref: {provider: "compute-engine", operationId: requestId, zone: resource.zone, projectId: resource.projectId}, status: "done"}, resource};
  }

  async start(resource: OwnedMachineResource, requestId: string): Promise<ProviderOperation> {
    return this.instanceAction(resource, "start", requestId);
  }

  async stop(resource: OwnedMachineResource, requestId: string): Promise<ProviderOperation> {
    return this.instanceAction(resource, "stop", requestId);
  }

  async observe(resource: OwnedMachineResource): Promise<ProviderObservation> {
    try {
      const instance = await this.request<ComputeInstance>(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}`, "GET");
      if (!hasOwnership(resource.labels, instance.labels)) return {observedState: "error", rawStatus: "OWNERSHIP_MISMATCH", ready: false, healthMessage: "Compute Engine ownership labels do not match."};
      const observedState = mapProviderState(instance.status ?? "UNKNOWN");
      return {observedState, rawStatus: instance.status ?? "UNKNOWN", instanceNumericId: instance.id, ready: observedState === "running"};
    } catch (error) {
      if (isNotFound(error)) return {observedState: "missing", rawStatus: "NOT_FOUND", ready: false, healthMessage: "Managed machine VM was not found."};
      throw error;
    }
  }

  async getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}> {
    const projectId = ref.projectId ?? CONFIG.projectId;
    const url = ref.zone ? `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/zones/${encodeURIComponent(ref.zone)}/operations/${encodeURIComponent(ref.operationId)}` : `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/global/operations/${encodeURIComponent(ref.operationId)}`;
    const operation = await this.request<ComputeOperation>(url, "GET");
    if (operation.status === "DONE" && operation.error?.errors?.length) return {status: "error", error: "Compute Engine reported an operation error."};
    return {status: operation.status === "DONE" ? "done" : "pending"};
  }

  private async instanceAction(resource: OwnedMachineResource, action: "start" | "stop", requestId: string): Promise<ProviderOperation> {
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}/${action}?requestId=${encodeURIComponent(requestId)}`;
    const operation = await this.request<ComputeOperation>(url, "POST");
    return {ref: {provider: "compute-engine", operationId: operationName(operation), zone: resource.zone, projectId: resource.projectId}, status: operation.status === "DONE" ? "done" : "pending"};
  }

  private async createDataDisk(resource: OwnedMachineResource, spec: ApprovedMachineSpec, requestId: string): Promise<void> {
    try {
      const operation = await this.request<ComputeOperation>(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/disks?requestId=${encodeURIComponent(requestId)}`, "POST", {
        name: resource.dataDiskName, type: `zones/${spec.zone}/diskTypes/pd-balanced`, sizeGb: "30", labels: resource.labels,
      });
      await this.waitForOperation(operation, resource.projectId, resource.zone);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.request<ComputeDisk>(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/disks/${encodeURIComponent(resource.dataDiskName ?? "")}`, "GET");
      if (!hasOwnership(resource.labels, existing.labels)) throw new Error("An existing machine data disk does not belong to this workspace.");
    }
  }

  private async createInstance(resource: OwnedMachineResource, spec: ApprovedMachineSpec, requestId: string): Promise<void> {
    try {
      const operation = await this.request<ComputeOperation>(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances?requestId=${encodeURIComponent(requestId)}`, "POST", {
        name: resource.instanceName,
        machineType: `zones/${spec.zone}/machineTypes/${spec.machineType}`,
        labels: resource.labels,
        tags: {items: ["keel-machine", "keel-iap-ssh"]},
        deletionProtection: true,
        serviceAccounts: [],
        disks: [
          {boot: true, autoDelete: true, initializeParams: {sourceImage: spec.image, diskSizeGb: "20", diskType: `zones/${spec.zone}/diskTypes/pd-balanced`}},
          {boot: false, autoDelete: false, deviceName: "keel-machine-data", source: `zones/${spec.zone}/disks/${resource.dataDiskName}`},
        ],
        networkInterfaces: [{network: `global/networks/${spec.network}`, ...(spec.subnetwork ? {subnetwork: spec.subnetwork.includes("/") ? spec.subnetwork : `regions/${spec.region}/subnetworks/${spec.subnetwork}`} : {}), accessConfigs: [{name: "External NAT", type: "ONE_TO_ONE_NAT"}]}],
        metadata: {items: [{key: "enable-oslogin", value: "TRUE"}, {key: "startup-script", value: machineStartupScript(spec, resource.dataDiskName ?? "")}]},
      });
      await this.waitForOperation(operation, resource.projectId, resource.zone);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
      const existing = await this.request<ComputeInstance>(`https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(resource.projectId)}/zones/${encodeURIComponent(resource.zone)}/instances/${encodeURIComponent(resource.instanceName)}`, "GET");
      if (!hasOwnership(resource.labels, existing.labels)) throw new Error("An existing machine VM does not belong to this workspace.");
    }
  }

  private async waitForOperation(operation: ComputeOperation, projectId: string, zone: string): Promise<void> {
    if (!operation.name || operation.status === "DONE") return;
    const operationId = operation.name.split("/").pop();
    if (!operationId) throw new Error("Compute Engine returned an invalid operation reference.");
    const url = `https://compute.googleapis.com/compute/v1/projects/${encodeURIComponent(projectId)}/zones/${encodeURIComponent(zone)}/operations/${encodeURIComponent(operationId)}`;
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
    const client = CONFIG.provisioningServiceAccount ? new Impersonated({sourceClient, targetPrincipal: CONFIG.provisioningServiceAccount, targetScopes: ["https://www.googleapis.com/auth/cloud-platform"], lifetime: 900}) : sourceClient;
    try {
      const response = await client.request<T>({url, method, data});
      return response.data;
    } catch (error) {
      const details = error as {code?: string | number; message?: string; response?: {status?: number; data?: unknown}};
      logger.error("Compute Engine machine request failed", {event: "keel.machine_compute_api_request", method, url, status: details.response?.status, code: details.code, message: details.message});
      throw error;
    }
  }
}

export function machineStartupScript(spec: ApprovedMachineSpec, dataDiskName: string): string {
  const release = JSON.stringify(spec.keelRelease);
  return `#!/usr/bin/env bash
set -euo pipefail
DATA_DIR=/var/lib/keel-machine
DATA_DEVICE=/dev/disk/by-id/google-${dataDiskName}
if ! id keel >/dev/null 2>&1; then useradd --system --home-dir "$DATA_DIR" --create-home keel; fi
for attempt in $(seq 1 60); do [ -b "$DATA_DEVICE" ] && break; sleep 2; done
if [ ! -b "$DATA_DEVICE" ]; then echo "Keel Cloud: persistent machine disk is missing; refusing to start" >&2; exit 1; fi
if ! blkid "$DATA_DEVICE" >/dev/null 2>&1; then mkfs.ext4 -F "$DATA_DEVICE"; fi
install -d "$DATA_DIR"
DATA_UUID=$(blkid -s UUID -o value "$DATA_DEVICE")
grep -q " $DATA_DIR ext4 " /etc/fstab || echo "UUID=$DATA_UUID $DATA_DIR ext4 defaults 0 2" >> /etc/fstab
mountpoint -q "$DATA_DIR" || mount "$DATA_DIR"
chown -R keel:keel "$DATA_DIR"
if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then apt-get update; apt-get install -y ca-certificates curl; curl -fsSL https://deb.nodesource.com/setup_22.x | bash -; apt-get install -y nodejs; fi
if ! command -v keel >/dev/null 2>&1; then npm install --global --ignore-scripts "keel-agent@${release}"; fi
ln -sf "$(command -v keel)" /usr/local/bin/keel-cloud-app
cat >/etc/systemd/system/keel-cloud-machine.service <<'UNIT'
[Unit]
Description=Keel Cloud managed machine
After=network-online.target local-fs.target
Wants=network-online.target
RequiresMountsFor=/var/lib/keel-machine

[Service]
Type=simple
User=keel
Group=keel
WorkingDirectory=/var/lib/keel-machine
Environment=HOME=/var/lib/keel-machine
Environment=PI_WEB_DATA_DIR=/var/lib/keel-machine
ExecStart=/usr/local/bin/keel-cloud-app /var/lib/keel-machine --host 127.0.0.1 --port 8787
Restart=on-failure
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now keel-cloud-machine.service
`;
}

async function reportProgress(onProgress: MachineProvisioningProgressHandler | undefined, step: OwnedMachineResource["provisioningStep"], resource: OwnedMachineResource): Promise<void> {
  if (!onProgress || !step) return;
  await onProgress({step, resource: {...resource, provisioningStep: step}});
}

function hasOwnership(expected: Record<string, string>, actual?: Record<string, string>): boolean {
  return actual?.["keel-cloud-managed"] === "true" && actual["keel-cloud-resource"] === "machine" && actual["keel-cloud-workspace"] === expected["keel-cloud-workspace"] && actual["keel-cloud-hub"] === expected["keel-cloud-hub"] && actual["keel-cloud-machine"] === expected["keel-cloud-machine"];
}
function assertOwned(resource: OwnedMachineResource, observation: ProviderObservation): void {
  if (observation.observedState === "error" || observation.observedState === "missing") throw new Error(observation.healthMessage ?? "Machine ownership could not be verified.");
  if (!observation.instanceNumericId) throw new Error("Compute Engine did not return a machine instance identity.");
  if (resource.instanceNumericId && resource.instanceNumericId !== observation.instanceNumericId) throw new Error("Compute Engine machine identity changed unexpectedly.");
}
function operationName(operation: ComputeOperation): string {
  const operationId = operation.name?.split("/").pop(); if (!operationId) throw new Error("Compute Engine did not return an operation reference."); return operationId;
}
function isNotFound(error: unknown): boolean {
  const value = error as {response?: {status?: number}; code?: number}; return value.response?.status === 404 || value.code === 404;
}
function isAlreadyExists(error: unknown): boolean {
  const value = error as {response?: {status?: number}; code?: number}; return value.response?.status === 409 || value.code === 409;
}
