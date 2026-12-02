import {createHash, randomUUID} from "node:crypto";
import type {
  ApprovedMachineSpec,
  MachineProvisioningProgress,
  OwnedMachineResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
} from "@keel-cloud/contracts";
import type {MachineProvider, MachineProvisioningProgressHandler} from "./machine-provider.js";

type MockState = "RUNNING" | "TERMINATED" | "PROVISIONING" | "STOPPING";

export class MockMachineProvider implements MachineProvider {
  private readonly states = new Map<string, MockState>();
  private readonly resources = new Map<string, OwnedMachineResource>();
  private readonly operations = new Map<string, "pending" | "done" | "error">();

  async provision(spec: ApprovedMachineSpec, _requestId: string, onProgress?: MachineProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedMachineResource}> {
    const resource: OwnedMachineResource = {
      machineId: spec.machineId,
      workspaceId: spec.workspaceId,
      hubId: spec.hubId,
      provider: "mock",
      projectId: spec.projectId,
      zone: spec.zone,
      region: spec.region,
      instanceName: `mock-machine-${spec.machineId}`,
      instanceNumericId: createHash("sha256").update(`${spec.workspaceId}:${spec.hubId}:${spec.machineId}`).digest("hex").slice(0, 16),
      bootDiskName: `mock-boot-${spec.machineId}`,
      dataDiskName: `mock-data-${spec.machineId}`,
      canonicalUrl: `http://127.0.0.1:8787/machine/${spec.machineId}`,
      labels: {
        "keel-cloud-managed": "true",
        "keel-cloud-resource": "machine",
        "keel-cloud-workspace": spec.workspaceId,
        "keel-cloud-hub": spec.hubId,
        "keel-cloud-machine": spec.machineId,
      },
    };
    this.resources.set(spec.machineId, resource);
    this.states.set(spec.machineId, "TERMINATED");
    if (onProgress) await onProgress({step: "stopped", resource: {...resource, provisioningStep: "stopped"}} satisfies MachineProvisioningProgress);
    return {operation: this.doneOperation("provision"), resource};
  }

  async start(resource: OwnedMachineResource, _requestId: string): Promise<ProviderOperation> {
    this.ensure(resource);
    this.states.set(resource.machineId, "RUNNING");
    return this.doneOperation("start");
  }

  async stop(resource: OwnedMachineResource, _requestId: string): Promise<ProviderOperation> {
    this.ensure(resource);
    this.states.set(resource.machineId, "TERMINATED");
    return this.doneOperation("stop");
  }

  async observe(resource: OwnedMachineResource): Promise<ProviderObservation> {
    this.ensure(resource);
    const state = this.states.get(resource.machineId) ?? "TERMINATED";
    return {
      observedState: state === "RUNNING" ? "running" : state === "STOPPING" ? "stopping" : state === "PROVISIONING" ? "provisioning" : "stopped",
      rawStatus: state,
      instanceNumericId: resource.instanceNumericId,
      ready: state === "RUNNING",
      healthMessage: state === "RUNNING" ? "Mock machine is running." : "Mock machine is offline.",
    };
  }

  async getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}> {
    return {status: this.operations.get(ref.operationId) ?? "done"};
  }

  setExternalState(machineId: string, state: MockState): void {
    this.states.set(machineId, state);
  }

  private ensure(resource: OwnedMachineResource): void {
    if (!this.resources.has(resource.machineId)) {
      this.resources.set(resource.machineId, resource);
      this.states.set(resource.machineId, "TERMINATED");
    }
  }

  private doneOperation(action: string): ProviderOperation {
    const operationId = `mock-machine-${action}-${randomUUID()}`;
    this.operations.set(operationId, "done");
    return {ref: {provider: "mock", operationId}, status: "done"};
  }
}
