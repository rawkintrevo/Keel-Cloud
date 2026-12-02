import {z} from "zod/mini";

export const roles = ["owner", "admin", "operator", "viewer"] as const;
export type Role = (typeof roles)[number];

export const membershipStatuses = ["active", "pending", "revoked"] as const;
export type MembershipStatus = (typeof membershipStatuses)[number];

export const desiredStates = ["running", "stopped"] as const;
export type DesiredState = (typeof desiredStates)[number];

export const observedStates = [
  "unknown",
  "provisioning",
  "staging",
  "running",
  "stopping",
  "stopped",
  "missing",
  "error",
] as const;
export type ObservedState = (typeof observedStates)[number];

export const readinessStates = ["unknown", "booting", "ready", "unhealthy", "offline"] as const;
export type ReadinessState = (typeof readinessStates)[number];

export const operationStates = [
  "accepted",
  "dispatching",
  "submitted",
  "checking",
  "succeeded",
  "failed",
  "superseded",
  "needs_attention",
] as const;
export type OperationState = (typeof operationStates)[number];

export const operationCommands = ["create", "start", "stop", "refresh"] as const;
export type OperationCommand = (typeof operationCommands)[number];

export const workflowStates = ["none", "dns_setup_pending", "provisioning", "awaiting_owner_setup", "ready", "needs_attention"] as const;
export type WorkflowState = (typeof workflowStates)[number];

export const domainStatuses = ["not_configured", "verification_pending", "verified", "failed"] as const;
export type DomainStatus = (typeof domainStatuses)[number];

const opaqueIdSchema = () => z.pipe(
  z.string().check(z.trim()),
  z.string().check(z.minLength(3), z.maxLength(80), z.regex(/^[a-zA-Z0-9_-]+$/)),
);

const requestIdSchema = z.pipe(
  z.string().check(z.trim()),
  z.string().check(z.minLength(8), z.maxLength(128), z.regex(/^[a-zA-Z0-9._:-]+$/)),
);

const normalizedEmailSchema = z.pipe(
  z.string().check(z.trim(), z.toLowerCase()),
  z.email().check(z.maxLength(254)),
);

const trimmedText = (minimum: number, maximum: number) => z.pipe(
  z.string().check(z.trim()),
  z.string().check(z.minLength(minimum), z.maxLength(maximum)),
);

export const hubRefSchema = z.object({
  workspaceId: opaqueIdSchema(),
  hubId: opaqueIdSchema(),
});

export const commandRefSchema = z.extend(hubRefSchema, {
  requestId: requestIdSchema,
});

export const startHubSchema = commandRefSchema;
export const stopHubSchema = z.extend(commandRefSchema, {
  acknowledgeDisruption: z.literal(true),
});
export const refreshHubSchema = hubRefSchema;

export const workspacePolicySchema = z.object({
  workspaceId: opaqueIdSchema(),
});

export const updateWorkspacePolicySchema = z.extend(workspacePolicySchema, {
  maxHubs: z.number().check(z.int(), z.gte(1), z.lte(100)),
  maxConcurrentRunningHubs: z.number().check(z.int(), z.gte(1), z.lte(100)),
  allowedPresets: z.array(z.literal("e2-small")).check(z.minLength(1), z.maxLength(1)),
});

export const createHubSchema = z.object({
  workspaceId: opaqueIdSchema(),
  name: trimmedText(1, 80),
  presetId: z.enum(["e2-small"]),
  requestId: requestIdSchema,
});

export const hostnameSchema = z.pipe(
  z.string().check(z.trim(), z.toLowerCase()),
  z.string().check(
    z.minLength(4),
    z.maxLength(253),
    z.regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, "Enter a hostname such as keel.mapache.tools."),
  ),
);

export const setHubDomainSchema = z.extend(hubRefSchema, {
  hostname: hostnameSchema,
  requestId: requestIdSchema,
});

export const verifyHubDomainSchema = hubRefSchema;
export const verifyHubSetupSchema = hubRefSchema;

export const machinePresetIds = ["small", "medium", "large"] as const;
export type MachinePresetId = (typeof machinePresetIds)[number];

export const machinePresetSchema = z.enum(machinePresetIds);

export const createMachineSchema = z.object({
  workspaceId: opaqueIdSchema(),
  hubId: opaqueIdSchema(),
  name: trimmedText(1, 80),
  presetId: machinePresetSchema,
  requestId: requestIdSchema,
});

export const machineCommandSchema = z.extend(hubRefSchema, {
  machineId: opaqueIdSchema(),
  requestId: requestIdSchema,
});

export const startMachineSchema = machineCommandSchema;
export const stopMachineSchema = z.extend(machineCommandSchema, {
  acknowledgeDisruption: z.literal(true),
});
export const refreshMachineSchema = z.extend(hubRefSchema, {
  machineId: opaqueIdSchema(),
});

export const inviteSchema = z.object({
  workspaceId: opaqueIdSchema(),
  email: normalizedEmailSchema,
  role: z.enum(["admin", "operator", "viewer"]),
});

export const acceptInvitationSchema = z.object({
  token: trimmedText(32, 256),
});

export const revokeMemberSchema = z.object({
  workspaceId: opaqueIdSchema(),
  uid: trimmedText(3, 128),
});

export const cancelInvitationSchema = z.object({
  workspaceId: opaqueIdSchema(),
  inviteId: z.uuid(),
});

export type HubRef = z.infer<typeof hubRefSchema>;
export type CommandRef = z.infer<typeof commandRefSchema>;

export interface WorkspaceDocument {
  name: string;
  lifecycle: "active" | "suspended";
  schemaVersion: number;
  createdAt?: unknown;
}

export interface MembershipDocument {
  workspaceId: string;
  role: Role;
  status: MembershipStatus;
  email?: string;
  displayName?: string;
  invitedBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface HubDocument {
  workspaceId: string;
  name: string;
  presetId: "e2-small";
  hostname?: string;
  canonicalUrl?: string;
  domainStatus?: DomainStatus;
  domainVerificationRecord?: string;
  domainVerificationToken?: string;
  domainVerifiedAt?: unknown;
  staticIp?: string;
  dnsInstructions?: string;
  desiredState: DesiredState;
  observedState: ObservedState;
  readiness: ReadinessState;
  workflowState: WorkflowState;
  activeOperationId?: string;
  runningReservation?: boolean;
  generation: number;
  requestedAt?: unknown;
  startedAt?: unknown;
  lastCheckedAt?: unknown;
  lastRefreshRequestedAt?: unknown;
  observationAgeSeconds?: number;
  lastSafeError?: SafeError;
  ownerSetupInstructions?: string;
  registrationClosed?: boolean;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface SafeError {
  code: string;
  message: string;
  correlationId: string;
}

export interface OperationDocument {
  workspaceId: string;
  hubId: string;
  command: OperationCommand;
  state: OperationState;
  requestId: string;
  actorUid: string;
  generation: number;
  correlationId: string;
  safeError?: SafeError;
  providerOperationId?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  completedAt?: unknown;
  providerOperationResolved?: boolean;
}

export interface WorkspacePolicyDocument {
  maxHubs: number;
  maxConcurrentRunningHubs: number;
  allowedPresets: Array<"e2-small">;
}

export interface WorkspaceUsageDocument {
  provisionedHubs: number;
  reservedRunningHubs: number;
}

export interface PlatformUsageDocument {
  provisionedHubs: number;
  reservedRunningHubs: number;
}

export interface MachinePresetDocument {
  machineType: "e2-medium" | "e2-standard-2" | "e2-standard-4";
  vcpus: number;
  memoryGiB: number;
  cpuDescription: string;
}

export interface MachineDocument {
  workspaceId: string;
  hubId: string;
  name: string;
  presetId: MachinePresetId;
  machineType: MachinePresetDocument["machineType"];
  desiredState: DesiredState;
  observedState: ObservedState;
  activeOperationId?: string;
  runningReservation?: boolean;
  generation: number;
  keelRelease: string;
  accessInstructions?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
  lastCheckedAt?: unknown;
  observationAgeSeconds?: number;
  lastSafeError?: SafeError;
}

export type MachineOperationCommand = "create" | "start" | "stop" | "refresh";

export interface MachineOperationDocument {
  workspaceId: string;
  hubId: string;
  machineId: string;
  command: MachineOperationCommand;
  state: OperationState;
  requestId: string;
  actorUid: string;
  generation: number;
  correlationId: string;
  providerOperationId?: string;
  providerOperationResolved?: boolean;
  safeError?: SafeError;
  createdAt?: unknown;
  updatedAt?: unknown;
  completedAt?: unknown;
}

export interface MachinePolicyDocument {
  maxMachines: number;
  maxConcurrentRunningMachines: number;
  allowedPresets: MachinePresetId[];
}

export interface MachineUsageDocument {
  provisionedMachines: number;
  reservedRunningMachines: number;
}

export interface OwnedMachineResource {
  machineId: string;
  workspaceId: string;
  hubId: string;
  provider: "mock" | "compute-engine";
  projectId: string;
  zone: string;
  region: string;
  instanceName: string;
  instanceNumericId?: string;
  bootDiskName?: string;
  dataDiskName?: string;
  canonicalUrl: string;
  labels: Record<string, string>;
  provisioningStep?: "boot_disk_created" | "data_disk_created" | "instance_created" | "stopped";
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface ApprovedMachineSpec {
  workspaceId: string;
  hubId: string;
  machineId: string;
  name: string;
  presetId: MachinePresetId;
  machineType: MachinePresetDocument["machineType"];
  projectId: string;
  zone: string;
  region: string;
  image: string;
  network: string;
  subnetwork?: string;
  hubUrl: string;
  keelRelease: string;
}

export interface MachineProvisioningProgress {
  step: OwnedMachineResource["provisioningStep"];
  resource: OwnedMachineResource;
}

export interface MachineJobDocument {
  workspaceId: string;
  hubId: string;
  machineId: string;
  operationId: string;
  command: MachineOperationCommand;
  generation: number;
  state: "pending" | "running" | "done" | "retry";
  attempts: number;
  leaseId?: string;
  leaseUntil?: unknown;
  availableAt?: unknown;
  provisioningStep?: OwnedMachineResource["provisioningStep"];
  lastSafeError?: SafeError;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export const machinePresets: Record<MachinePresetId, MachinePresetDocument> = {
  small: {machineType: "e2-medium", vcpus: 2, memoryGiB: 4, cpuDescription: "Shared CPU; 2 visible vCPUs, approximately 1 sustained vCPU"},
  medium: {machineType: "e2-standard-2", vcpus: 2, memoryGiB: 8, cpuDescription: "2 vCPUs"},
  large: {machineType: "e2-standard-4", vcpus: 4, memoryGiB: 16, cpuDescription: "4 vCPUs"},
};

export interface ProviderOperationRef {
  provider: "mock" | "compute-engine";
  operationId: string;
  zone?: string;
  projectId?: string;
}

export interface ProviderOperation {
  ref: ProviderOperationRef;
  status: "pending" | "done";
}

export interface ProviderObservation {
  observedState: ObservedState;
  rawStatus: string;
  instanceNumericId?: string;
  ready: boolean;
  registrationClosed?: boolean;
  healthMessage?: string;
}

export interface OwnedHubResource {
  hubId: string;
  workspaceId: string;
  provider: "mock" | "compute-engine";
  projectId: string;
  zone: string;
  region: string;
  instanceName: string;
  instanceNumericId?: string;
  diskName?: string;
  addressName?: string;
  staticIp?: string;
  canonicalUrl: string;
  labels: Record<string, string>;
  provisioningStep?: ProvisioningStep;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export type ProvisioningStep = "address_reserved" | "disk_created" | "instance_created" | "stopped";

export interface ProviderProvisioningProgress {
  step: ProvisioningStep;
  resource: OwnedHubResource;
}

export interface ApprovedHubSpec {
  workspaceId: string;
  hubId: string;
  name: string;
  presetId: "e2-small";
  projectId: string;
  zone: string;
  region: string;
  hostname: string;
  canonicalUrl: string;
  image: string;
  network: string;
  subnetwork?: string;
}

export type JobKind = "create" | "start" | "stop" | "refresh";

export interface JobOutboxDocument {
  workspaceId: string;
  hubId: string;
  operationId: string;
  command: JobKind;
  generation: number;
  state: "pending" | "running" | "done" | "retry";
  attempts: number;
  leaseId?: string;
  leaseUntil?: unknown;
  availableAt?: unknown;
  provisioningStep?: ProvisioningStep;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface CommandResponse {
  accepted: true;
  operationId: string;
  correlationId: string;
}

export interface InviteResponse {
  inviteId: string;
  inviteUrl: string;
  expiresAt: string;
}

export interface AuditEventDocument {
  actorUid: string;
  action: string;
  resourceId?: string;
  outcome: "accepted" | "rejected" | "succeeded" | "failed";
  correlationId: string;
  createdAt?: unknown;
}

export function isActiveRole(role: Role, allowed: readonly Role[]): boolean {
  return allowed.includes(role);
}

export function canStartOrStop(role: Role): boolean {
  return role === "owner" || role === "admin" || role === "operator";
}

export function canManageMembers(role: Role): boolean {
  return role === "owner" || role === "admin";
}

export function canCreateHub(role: Role): boolean {
  return role === "owner" || role === "admin";
}

export function canReadAudit(role: Role): boolean {
  return role === "owner" || role === "admin";
}
