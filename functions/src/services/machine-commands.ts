import {createHash, randomUUID} from "node:crypto";
import type {
  CommandResponse,
  HubDocument,
  MachineDocument,
  MachineOperationDocument,
  MachinePolicyDocument,
  MachineUsageDocument,
} from "@keel-cloud/contracts";
import {FieldValue, db} from "../firebase.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {getActiveMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {auditInTransaction} from "../audit/write.js";
import {CONFIG} from "../config.js";
import {machinePresets} from "@keel-cloud/contracts";
import {enforceRateLimitKey} from "./rate-limits.js";

const mutateRoles = ["owner", "admin", "operator"] as const;
const createRoles = ["owner", "admin"] as const;

export async function acceptCreateMachine(
  principal: Principal,
  input: {workspaceId: string; hubId: string; name: string; presetId: "small" | "medium" | "large"; requestId: string},
): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const payloadHash = hashPayload(input);
  const receiptRef = db.doc(paths.receipt(hashReceipt(principal.uid, input.workspaceId, input.hubId, "machine-create", input.requestId)));
  const machineId = randomUUID();
  const operationId = randomUUID();
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const workspaceRef = db.doc(paths.workspace(input.workspaceId));
  const policyRef = db.doc(paths.machinePolicy(input.workspaceId));
  const usageRef = db.doc(paths.machineUsage(input.workspaceId));
  const platformUsageRef = db.doc(paths.platformMachineUsage());
  await enforceRateLimitKey(`create-machine:${principal.uid}:${input.workspaceId}`, 10, 60 * 60 * 1000, "Machine creation is temporarily rate-limited.");
  return db.runTransaction(async (transaction) => {
    const [receiptSnapshot, workspaceSnapshot, hubSnapshot, policySnapshot, usageSnapshot, platformSnapshot] = await Promise.all([
      transaction.get(receiptRef), transaction.get(workspaceRef), transaction.get(hubRef), transaction.get(policyRef), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, createRoles);
    if (receiptSnapshot.exists) {
      const receipt = receiptSnapshot.data() as {payloadHash?: string; operationId: string; correlationId: string};
      if (receipt.payloadHash !== payloadHash) throw new AppError("idempotency-conflict", "This request ID was already used with a different machine payload.");
      return {accepted: true, operationId: receipt.operationId, correlationId: receipt.correlationId};
    }
    if (!workspaceSnapshot.exists || !hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.workspaceId !== input.workspaceId) throw new AppError("permission-denied", "Hub ownership could not be verified.");
    if (hub.workflowState !== "ready" || !hub.canonicalUrl) throw new AppError("failed-precondition", "Complete Hub setup before adding a machine.");
    if (CONFIG.provider === "compute-engine" && !CONFIG.machineProvisioningEnabled) throw new AppError("failed-precondition", "Machine provisioning is not enabled in this deployment yet.");
    const policy = policySnapshot.exists ? policySnapshot.data() as MachinePolicyDocument : defaultMachinePolicy();
    const usage = usageSnapshot.exists ? usageSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
    const platform = platformSnapshot.exists ? platformSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
    if (!policy.allowedPresets.includes(input.presetId)) throw new AppError("invalid-argument", "That machine size is not allowed by the workspace policy.");
    if (usage.provisionedMachines >= policy.maxMachines || platform.provisionedMachines >= CONFIG.globalMaxMachines) throw new AppError("quota-exceeded", "The machine quota for this workspace or platform is full.");
    const machine: MachineDocument = {
      workspaceId: input.workspaceId, hubId: input.hubId, name: input.name, presetId: input.presetId,
      machineType: machinePresets[input.presetId].machineType, desiredState: "stopped", observedState: "unknown", generation: 1,
      keelRelease: CONFIG.machineRelease, accessInstructions: accessInstructions(hub.canonicalUrl), activeOperationId: operationId,
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    const operation: MachineOperationDocument = {
      workspaceId: input.workspaceId, hubId: input.hubId, machineId, command: "create", state: "accepted", requestId: input.requestId,
      actorUid: principal.uid, generation: 1, correlationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(db.doc(paths.workspaceMachine(input.workspaceId, input.hubId, machineId)), machine);
    transaction.create(db.doc(paths.machineOperation(input.workspaceId, input.hubId, machineId, operationId)), operation);
    transaction.create(db.doc(paths.machineOutbox(operationId)), {
      workspaceId: input.workspaceId, hubId: input.hubId, machineId, operationId, command: "create", generation: 1,
      state: "pending", attempts: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.create(receiptRef, {payloadHash, operationId, correlationId, actorUid: principal.uid, machineId, createdAt: FieldValue.serverTimestamp()});
    transaction.set(usageRef, {...usage, provisionedMachines: usage.provisionedMachines + 1, updatedAt: FieldValue.serverTimestamp()});
    transaction.set(platformUsageRef, {...platform, provisionedMachines: platform.provisionedMachines + 1, updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "create_machine", resourceId: machineId, outcome: "accepted", correlationId});
    return {accepted: true, operationId, correlationId};
  });
}

export async function acceptMachineStartStop(
  principal: Principal,
  input: {workspaceId: string; hubId: string; machineId: string; requestId: string; action: "start" | "stop"; acknowledgeDisruption?: true},
): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const payloadHash = hashPayload(input);
  const receiptRef = db.doc(paths.receipt(hashReceipt(principal.uid, input.workspaceId, `${input.hubId}:${input.machineId}`, `machine-${input.action}`, input.requestId)));
  const operationId = randomUUID();
  const machineRef = db.doc(paths.workspaceMachine(input.workspaceId, input.hubId, input.machineId));
  const usageRef = db.doc(paths.machineUsage(input.workspaceId));
  const platformUsageRef = db.doc(paths.platformMachineUsage());
  await enforceRateLimitKey(`machine-lifecycle:${principal.uid}:${input.workspaceId}`, 30, 60 * 60 * 1000, "Machine lifecycle commands are temporarily rate-limited.");
  return db.runTransaction(async (transaction) => {
    const [receiptSnapshot, machineSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([
      transaction.get(receiptRef), transaction.get(machineRef), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, mutateRoles);
    if (receiptSnapshot.exists) {
      const receipt = receiptSnapshot.data() as {payloadHash?: string; operationId: string; correlationId: string};
      if (receipt.payloadHash !== payloadHash) throw new AppError("idempotency-conflict", "This request ID was already used with a different machine command.");
      return {accepted: true, operationId: receipt.operationId, correlationId: receipt.correlationId};
    }
    if (!machineSnapshot.exists) throw new AppError("not-found", "The requested machine does not exist in this Hub.");
    const machine = machineSnapshot.data() as MachineDocument;
    if (machine.workspaceId !== input.workspaceId || machine.hubId !== input.hubId) throw new AppError("permission-denied", "Machine ownership could not be verified.");
    if (input.action === "stop" && input.acknowledgeDisruption !== true) throw new AppError("confirmation-required", "Stopping a machine requires disruption acknowledgement.");
    const activeOperationRef = machine.activeOperationId ? db.doc(paths.machineOperation(input.workspaceId, input.hubId, input.machineId, machine.activeOperationId)) : null;
    const activeOperationSnapshot = activeOperationRef ? await transaction.get(activeOperationRef) : null;
    const supersedingStop = input.action === "stop" && activeOperationSnapshot?.exists && ["start", "create"].includes((activeOperationSnapshot.data() as MachineOperationDocument).command);
    if (!supersedingStop && machine.activeOperationId) throw new AppError("operation-in-flight", "Another machine operation is already in progress.");
    if (!supersedingStop && input.action === "start" && machine.desiredState === "running") throw new AppError("already-running", "This machine is already requested to stay running.");
    if (!supersedingStop && input.action === "stop" && machine.desiredState === "stopped") throw new AppError("already-stopped", "This machine is already requested to stay stopped.");
    const usage = usageSnapshot.exists ? usageSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
    const platform = platformSnapshot.exists ? platformSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
    const reserve = input.action === "start" && machine.runningReservation !== true;
    if (reserve && (usage.reservedRunningMachines >= CONFIG.workspaceMaxRunningMachines || platform.reservedRunningMachines >= CONFIG.globalMaxRunningMachines)) throw new AppError("quota-exceeded", "The concurrent running machine quota is full.");
    const operation: MachineOperationDocument = {
      workspaceId: input.workspaceId, hubId: input.hubId, machineId: input.machineId, command: input.action, state: "accepted", requestId: input.requestId,
      actorUid: principal.uid, generation: machine.generation + 1, correlationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(db.doc(paths.machineOperation(input.workspaceId, input.hubId, input.machineId, operationId)), operation);
    transaction.create(db.doc(paths.machineOutbox(operationId)), {workspaceId: input.workspaceId, hubId: input.hubId, machineId: input.machineId, operationId, command: input.action, generation: operation.generation, state: "pending", attempts: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.create(receiptRef, {payloadHash, operationId, correlationId, actorUid: principal.uid, machineId: input.machineId, createdAt: FieldValue.serverTimestamp()});
    if (supersedingStop && activeOperationRef) transaction.update(activeOperationRef, {state: "superseded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.update(machineRef, {desiredState: input.action === "start" ? "running" : "stopped", activeOperationId: operationId, generation: operation.generation, ...(reserve ? {runningReservation: true} : {}), lastSafeError: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
    if (reserve) {
      transaction.set(usageRef, {...usage, reservedRunningMachines: usage.reservedRunningMachines + 1, updatedAt: FieldValue.serverTimestamp()});
      transaction.set(platformUsageRef, {...platform, reservedRunningMachines: platform.reservedRunningMachines + 1, updatedAt: FieldValue.serverTimestamp()});
    }
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: `machine_${input.action}`, resourceId: input.machineId, outcome: "accepted", correlationId});
    return {accepted: true, operationId, correlationId};
  });
}

export async function acceptMachineRefresh(principal: Principal, input: {workspaceId: string; hubId: string; machineId: string}): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const operationId = randomUUID();
  const machineRef = db.doc(paths.workspaceMachine(input.workspaceId, input.hubId, input.machineId));
  await enforceRateLimitKey(`machine-refresh:${principal.uid}:${input.workspaceId}:${input.machineId}`, 20, 60 * 60 * 1000, "Machine status refresh is temporarily rate-limited.");
  await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(machineRef);
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    if (!snapshot.exists) throw new AppError("not-found", "The requested machine does not exist in this Hub.");
    if (membership.status !== "active") throw new AppError("permission-denied", "Your workspace membership is not active.");
    const machine = snapshot.data() as MachineDocument;
    if (machine.workspaceId !== input.workspaceId || machine.hubId !== input.hubId) throw new AppError("permission-denied", "Machine ownership could not be verified.");
    const operation: MachineOperationDocument = {workspaceId: input.workspaceId, hubId: input.hubId, machineId: input.machineId, command: "refresh", state: "accepted", requestId: randomUUID(), actorUid: principal.uid, generation: machine.generation, correlationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()};
    transaction.create(db.doc(paths.machineOperation(input.workspaceId, input.hubId, input.machineId, operationId)), operation);
    transaction.create(db.doc(paths.machineOutbox(operationId)), {workspaceId: input.workspaceId, hubId: input.hubId, machineId: input.machineId, operationId, command: "refresh", generation: machine.generation, state: "pending", attempts: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.update(machineRef, {lastCheckedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "refresh_machine", resourceId: input.machineId, outcome: "accepted", correlationId});
  });
  return {accepted: true, operationId, correlationId};
}

export function defaultMachinePolicy(): MachinePolicyDocument {
  return {maxMachines: CONFIG.workspaceMaxMachines, maxConcurrentRunningMachines: CONFIG.workspaceMaxRunningMachines, allowedPresets: ["small", "medium", "large"]};
}
export function emptyMachineUsage(): MachineUsageDocument {
  return {provisionedMachines: 0, reservedRunningMachines: 0};
}
export function accessInstructions(hubUrl: string): string {
  return `The machine runs Keel on loopback at http://127.0.0.1:8787. Use the administrator-provided IAP SSH tunnel to reach it, then choose Connect existing Hub in Keel and enter ${hubUrl}. Pairing is completed in Keel; the portal does not receive pairing credentials. GCP access must be granted separately by an administrator.`;
}
function hashReceipt(uid: string, workspaceId: string, resourceId: string, action: string, requestId: string): string {
  return createHash("sha256").update(`${uid}:${workspaceId}:${resourceId}:${action}:${requestId}`).digest("hex");
}
function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
