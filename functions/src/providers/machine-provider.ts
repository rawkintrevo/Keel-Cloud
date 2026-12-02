import type {
  ApprovedMachineSpec,
  MachineProvisioningProgress,
  OwnedMachineResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
} from "@keel-cloud/contracts";

export type MachineProvisioningProgressHandler = (progress: MachineProvisioningProgress) => Promise<void>;

export interface MachineProvider {
  provision(spec: ApprovedMachineSpec, requestId: string, onProgress?: MachineProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedMachineResource}>;
  start(resource: OwnedMachineResource, requestId: string): Promise<ProviderOperation>;
  stop(resource: OwnedMachineResource, requestId: string): Promise<ProviderOperation>;
  observe(resource: OwnedMachineResource): Promise<ProviderObservation>;
  getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}>;
}
