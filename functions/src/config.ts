import type {WorkspacePolicyDocument} from "@keel-cloud/contracts";

export const CONFIG = {
  projectId: process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT ?? "local-keel-cloud",
  provider: process.env.KEEL_PROVIDER === "compute-engine" ? "compute-engine" : "mock",
  provisioningEnabled: process.env.KEEL_ENABLE_LIVE_PROVISIONING === "true",
  machineProvisioningEnabled: process.env.KEEL_ENABLE_MACHINE_PROVISIONING === "true",
  defaultZone: process.env.KEEL_DEFAULT_ZONE ?? "us-central1-a",
  defaultRegion: process.env.KEEL_DEFAULT_REGION ?? "us-central1",
  allowedImage: process.env.KEEL_ALLOWED_IMAGE ?? "projects/ubuntu-os-cloud/global/images/family/ubuntu-2404-lts-amd64",
  network: process.env.KEEL_NETWORK ?? "keel-cloud",
  subnetwork: process.env.KEEL_SUBNETWORK ?? "",
  provisioningServiceAccount: process.env.KEEL_PROVISIONING_SERVICE_ACCOUNT ?? "",
  dnsManagedZone: process.env.KEEL_DNS_MANAGED_ZONE ?? "",
  hubRelease: process.env.KEEL_HUB_RELEASE ?? "0.128.0",
  machineRelease: process.env.KEEL_MACHINE_RELEASE ?? process.env.KEEL_HUB_RELEASE ?? "0.128.0",
  globalMaxHubs: Number(process.env.KEEL_GLOBAL_MAX_HUBS ?? 2),
  globalMaxRunningHubs: Number(process.env.KEEL_GLOBAL_MAX_RUNNING_HUBS ?? 2),
  workspaceMaxMachines: Number(process.env.KEEL_WORKSPACE_MAX_MACHINES ?? 3),
  workspaceMaxRunningMachines: Number(process.env.KEEL_WORKSPACE_MAX_RUNNING_MACHINES ?? 2),
  globalMaxMachines: Number(process.env.KEEL_GLOBAL_MAX_MACHINES ?? 6),
  globalMaxRunningMachines: Number(process.env.KEEL_GLOBAL_MAX_RUNNING_MACHINES ?? 4),
  operationMaxAgeMs: 15 * 60 * 1000,
  observationFreshnessMs: 2 * 60 * 1000,
  invitationTtlMs: 7 * 24 * 60 * 60 * 1000,
} as const;

export const defaultWorkspacePolicy: WorkspacePolicyDocument = {
  maxHubs: 1,
  maxConcurrentRunningHubs: 1,
  allowedPresets: ["e2-small"],
};

export function isEmulator(): boolean {
  return Boolean(process.env.FUNCTIONS_EMULATOR || process.env.FIRESTORE_EMULATOR_HOST);
}

export function safeProjectId(): string {
  return CONFIG.projectId;
}
