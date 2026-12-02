import type {
  ApprovedHubSpec,
  OwnedHubResource,
  ProviderObservation,
  ProviderOperation,
  ProviderOperationRef,
  ProviderProvisioningProgress,
} from "@keel-cloud/contracts";

export type ProvisioningProgressHandler = (progress: ProviderProvisioningProgress) => Promise<void>;

export interface ComputeProvider {
  provision(spec: ApprovedHubSpec, requestId: string, onProgress?: ProvisioningProgressHandler): Promise<{operation: ProviderOperation; resource: OwnedHubResource}>;
  start(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation>;
  stop(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation>;
  observe(resource: OwnedHubResource): Promise<ProviderObservation>;
  getOperation(ref: ProviderOperationRef): Promise<{status: "pending" | "done" | "error"; error?: string}>;
}
