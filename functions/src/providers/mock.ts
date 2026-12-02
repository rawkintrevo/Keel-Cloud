import type {
  ApprovedHubSpec,
  OwnedHubResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
  ProviderProvisioningProgress,
} from "@keel-cloud/contracts";
import {createHash, randomUUID} from "node:crypto";
import type {ComputeProvider, ProvisioningProgressHandler} from "./provider.js";

type MockState = "RUNNING" | "TERMINATED" | "PROVISIONING" | "STOPPING";

export class MockComputeProvider implements ComputeProvider {
  private readonly states = new Map<string, MockState>();
  private readonly operations = new Map<string, "pending" | "done" | "error">();
  private readonly resources = new Map<string, OwnedHubResource>();

  async provision(spec: ApprovedHubSpec, _requestId: string, onProgress?: ProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedHubResource}> {
    const resource: OwnedHubResource = {
      hubId: spec.hubId,
      workspaceId: spec.workspaceId,
      provider: "mock",
      projectId: spec.projectId,
      zone: spec.zone,
      region: spec.region,
      instanceName: `mock-${spec.hubId}`,
      instanceNumericId: createHash("sha256").update(`${spec.workspaceId}:${spec.hubId}`).digest("hex").slice(0, 16),
      diskName: `mock-disk-${spec.hubId}`,
      addressName: `mock-address-${spec.hubId}`,
      staticIp: "192.0.2.10",
      canonicalUrl: `mock://${spec.hubId}`,
      labels: {"keel-cloud-managed": "true", "keel-cloud-workspace": spec.workspaceId, "keel-cloud-hub": spec.hubId},
    };
    this.resources.set(spec.hubId, resource);
    this.states.set(spec.hubId, "TERMINATED");
    if (onProgress) await onProgress({step: "stopped", resource: {...resource, provisioningStep: "stopped"} satisfies ProviderProvisioningProgress["resource"]});
    return {operation: this.doneOperation("provision"), resource};
  }

  async start(resource: OwnedHubResource, _requestId: string): Promise<ProviderOperation> {
    this.ensure(resource);
    this.states.set(resource.hubId, "RUNNING");
    return this.doneOperation("start");
  }

  async stop(resource: OwnedHubResource, _requestId: string): Promise<ProviderOperation> {
    this.ensure(resource);
    this.states.set(resource.hubId, "TERMINATED");
    return this.doneOperation("stop");
  }

  async observe(resource: OwnedHubResource): Promise<ProviderObservation> {
    this.ensure(resource);
    const state = this.states.get(resource.hubId) ?? "TERMINATED";
    return {
      observedState: state === "RUNNING" ? "running" : state === "STOPPING" ? "stopping" : state === "PROVISIONING" ? "provisioning" : "stopped",
      rawStatus: state,
      instanceNumericId: resource.instanceNumericId,
      ready: state === "RUNNING",
      healthMessage: state === "RUNNING" ? "Mock Hub health verified." : "Mock Hub is offline.",
    };
  }

  async getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}> {
    return {status: this.operations.get(ref.operationId) ?? "done"};
  }

  setExternalState(hubId: string, state: MockState): void {
    this.states.set(hubId, state);
  }

  private ensure(resource: OwnedHubResource): void {
    if (!this.resources.has(resource.hubId)) {
      this.resources.set(resource.hubId, resource);
      this.states.set(resource.hubId, "TERMINATED");
    }
  }

  private doneOperation(action: string): ProviderOperation {
    const operationId = `mock-${action}-${randomUUID()}`;
    this.operations.set(operationId, "done");
    return {ref: {provider: "mock", operationId}, status: "done"};
  }
}
