import {createHash, randomUUID} from "node:crypto";
import type {
  CommandResponse,
  HubDocument,
  OperationDocument,
  JobOutboxDocument,
  PlatformUsageDocument,
  WorkspacePolicyDocument,
  WorkspaceUsageDocument,
} from "@keel-cloud/contracts";
import {FieldValue, db} from "../firebase.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {validateDesiredTransition} from "../domain/lifecycle.js";
import {getActiveMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {auditInTransaction} from "../audit/write.js";
import {CONFIG, defaultWorkspacePolicy} from "../config.js";
import {enforceRateLimitKey} from "./rate-limits.js";

const lifecycleRoles = ["owner", "admin", "operator"] as const;

export async function acceptStartStop(
  principal: Principal,
  input: {workspaceId: string; hubId: string; requestId: string; action: "start" | "stop"; acknowledgeDisruption?: true},
): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const payloadHash = hashPayload(input);
  const receiptId = hashReceipt(principal.uid, input.workspaceId, input.hubId, input.action, input.requestId);
  const receiptRef = db.doc(paths.receipt(receiptId));
  const operationId = randomUUID();
  const operationRef = db.doc(paths.operation(input.workspaceId, input.hubId, operationId));
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const policyRef = db.doc(paths.policy(input.workspaceId));
  const usageRef = db.doc(paths.usage(input.workspaceId));
  const platformUsageRef = db.doc(paths.platformUsage());

  await enforceRateLimitKey(`lifecycle:${principal.uid}:${input.workspaceId}`, 30, 60 * 60 * 1000, "Lifecycle commands are temporarily rate-limited.");

  return db.runTransaction(async (transaction) => {
    const [receiptSnapshot, hubSnapshot, policySnapshot, usageSnapshot, platformUsageSnapshot] = await Promise.all([
      transaction.get(receiptRef),
      transaction.get(hubRef),
      transaction.get(policyRef),
      transaction.get(usageRef),
      transaction.get(platformUsageRef),
    ]);
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, lifecycleRoles);
    if (receiptSnapshot.exists) {
      const receipt = receiptSnapshot.data() as {payloadHash: string; operationId: string; correlationId: string};
      if (receipt.payloadHash !== payloadHash) throw new AppError("idempotency-conflict", "This request ID was already used with a different command.");
      return {accepted: true, operationId: receipt.operationId, correlationId: receipt.correlationId};
    }
    if (!hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
    const hub = hubSnapshot.data() as HubDocument;
    const activeOperationRef = hub.activeOperationId ? db.doc(paths.operation(input.workspaceId, input.hubId, hub.activeOperationId)) : null;
    const activeOperationSnapshot = activeOperationRef ? await transaction.get(activeOperationRef) : null;
    if (hub.workspaceId !== input.workspaceId) throw new AppError("permission-denied", "Hub ownership could not be verified.");
    const canManageProtectedSetup = membership.role === "owner" || membership.role === "admin";
    if (input.action === "start" && hub.workflowState !== "ready" && !(hub.workflowState === "awaiting_owner_setup" && canManageProtectedSetup)) {
      throw new AppError("failed-precondition", "Complete the protected Keel owner setup before starting this Hub from the portal.");
    }
    if (input.action === "stop" && input.acknowledgeDisruption !== true) {
      throw new AppError("confirmation-required", "Stopping a Hub requires disruption acknowledgement.");
    }
    const canSupersedeStartup = input.action === "stop" && activeOperationSnapshot?.exists &&
      ["start", "create"].includes((activeOperationSnapshot.data() as OperationDocument).command);
    if (!(canSupersedeStartup && input.action === "stop")) {
      validateDesiredTransition(hub.desiredState, input.action, hub.activeOperationId);
    }
    const policy = policySnapshot.exists ? policySnapshot.data() as WorkspacePolicyDocument : defaultWorkspacePolicy;
    const usage = usageSnapshot.exists ? usageSnapshot.data() as WorkspaceUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
    const platformUsage = platformUsageSnapshot.exists ? platformUsageSnapshot.data() as PlatformUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
    const reserveRunningSlot = input.action === "start" && hub.runningReservation !== true;
    if (reserveRunningSlot && usage.reservedRunningHubs >= policy.maxConcurrentRunningHubs) {
      throw new AppError("quota-exceeded", "This workspace has reached its concurrent running Hub limit.");
    }
    if (reserveRunningSlot && platformUsage.reservedRunningHubs >= CONFIG.globalMaxRunningHubs) {
      throw new AppError("quota-exceeded", "The platform has reached its concurrent running Hub limit.");
    }
    const operation: OperationDocument = {
      workspaceId: input.workspaceId,
      hubId: input.hubId,
      command: input.action,
      state: "accepted",
      requestId: input.requestId,
      actorUid: principal.uid,
      generation: hub.generation + 1,
      correlationId,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    const job: JobOutboxDocument = {
      workspaceId: input.workspaceId,
      hubId: input.hubId,
      operationId,
      command: input.action,
      generation: operation.generation,
      state: "pending",
      attempts: 0,
      createdAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(operationRef, operation);
    transaction.create(db.doc(paths.outbox(operationId)), job);
    if (canSupersedeStartup && activeOperationRef) {
      transaction.update(activeOperationRef, {state: "superseded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    }
    transaction.create(receiptRef, {payloadHash, operationId, correlationId, actorUid: principal.uid, createdAt: FieldValue.serverTimestamp()});
    transaction.update(hubRef, {
      desiredState: input.action === "start" ? "running" : "stopped",
      activeOperationId: operationId,
      ...(reserveRunningSlot ? {runningReservation: true} : {}),
      generation: operation.generation,
      requestedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
      lastSafeError: FieldValue.delete(),
    });
    if (reserveRunningSlot) {
      transaction.set(usageRef, {
        provisionedHubs: usage.provisionedHubs,
        reservedRunningHubs: usage.reservedRunningHubs + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });
      transaction.set(platformUsageRef, {
        provisionedHubs: platformUsage.provisionedHubs,
        reservedRunningHubs: platformUsage.reservedRunningHubs + 1,
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: input.action, resourceId: input.hubId, outcome: "accepted", correlationId});
    return {accepted: true, operationId, correlationId};
  });
}

export async function acceptRefresh(principal: Principal, input: {workspaceId: string; hubId: string}): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const operationId = randomUUID();
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const operationRef = db.doc(paths.operation(input.workspaceId, input.hubId, operationId));
  const jobRef = db.doc(paths.outbox(operationId));
  await enforceRateLimitKey(`refresh:${principal.uid}:${input.workspaceId}:${input.hubId}`, 20, 60 * 60 * 1000, "Status refresh is temporarily rate-limited.");
  await db.runTransaction(async (transaction) => {
    const [hubSnapshot] = await Promise.all([transaction.get(hubRef)]);
    if (!hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    if (!membership.role) throw new AppError("permission-denied", "Membership could not be verified.");
    const hub = hubSnapshot.data() as HubDocument;
    if (timestampMillis(hub.lastRefreshRequestedAt) > Date.now() - 15_000) {
      throw new AppError("rate-limited", "Status refresh is limited to once every 15 seconds per Hub.");
    }
    const operation: OperationDocument = {
      workspaceId: input.workspaceId, hubId: input.hubId, command: "refresh", state: "accepted", requestId: randomUUID(),
      actorUid: principal.uid, generation: hub.generation, correlationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    const job: JobOutboxDocument = {
      workspaceId: input.workspaceId, hubId: input.hubId, operationId, command: "refresh", generation: hub.generation,
      state: "pending", attempts: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(operationRef, operation);
    transaction.create(jobRef, job);
    transaction.update(hubRef, {lastRefreshRequestedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "refresh", resourceId: input.hubId, outcome: "accepted", correlationId});
  });
  return {accepted: true, operationId, correlationId};
}

export async function acceptCreateHub(principal: Principal, input: {workspaceId: string; name: string; presetId: "e2-small"; requestId: string}): Promise<CommandResponse> {
  const correlationId = randomUUID();
  const receiptId = hashReceipt(principal.uid, input.workspaceId, "new", "create", input.requestId);
  const receiptRef = db.doc(paths.receipt(receiptId));
  const hubId = randomUUID();
  const operationId = randomUUID();
  const workspaceRef = db.doc(paths.workspace(input.workspaceId));
  const policyRef = db.doc(paths.policy(input.workspaceId));
  const usageRef = db.doc(paths.usage(input.workspaceId));
  const platformUsageRef = db.doc(paths.platformUsage());
  await enforceRateLimitKey(`create-hub:${principal.uid}:${input.workspaceId}`, 10, 60 * 60 * 1000, "Hub creation is temporarily rate-limited.");
  return db.runTransaction(async (transaction) => {
    const [receiptSnapshot, workspaceSnapshot, policySnapshot, usageSnapshot, platformUsageSnapshot] = await Promise.all([
      transaction.get(receiptRef), transaction.get(workspaceRef), transaction.get(policyRef), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, ["owner", "admin"]);
    if (receiptSnapshot.exists) {
      const receipt = receiptSnapshot.data() as {payloadHash?: string; operationId: string; correlationId: string};
      if (receipt.payloadHash !== hashPayload(input)) throw new AppError("idempotency-conflict", "This request ID was already used with a different Hub payload.");
      return {accepted: true, operationId: receipt.operationId, correlationId: receipt.correlationId};
    }
    if (!workspaceSnapshot.exists) throw new AppError("not-found", "The requested workspace does not exist.");
    if (!CONFIG.provisioningEnabled) throw new AppError("failed-precondition", "Automated Hub provisioning is not enabled in this deployment yet.");
    if (CONFIG.provider === "compute-engine" && (!CONFIG.subnetwork || CONFIG.network === "default")) {
      throw new AppError("failed-precondition", "Live Hub provisioning requires an explicitly configured dedicated VPC and subnetwork.");
    }
    const policy = policySnapshot.exists ? policySnapshot.data() as WorkspacePolicyDocument : defaultWorkspacePolicy;
    const usage = usageSnapshot.exists ? usageSnapshot.data() as WorkspaceUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
    const platformUsage = platformUsageSnapshot.exists ? platformUsageSnapshot.data() as PlatformUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
    if (!policy.allowedPresets.includes(input.presetId)) throw new AppError("invalid-argument", "That Hub preset is not allowed by the workspace policy.");
    if (usage.provisionedHubs >= policy.maxHubs || platformUsage.provisionedHubs >= CONFIG.globalMaxHubs) throw new AppError("quota-exceeded", "The Hub quota for this workspace or platform is full.");
    const hub: HubDocument = {
      workspaceId: input.workspaceId, name: input.name, presetId: input.presetId,
      desiredState: "stopped", observedState: "unknown", readiness: "unknown", workflowState: "dns_setup_pending", domainStatus: "not_configured", generation: 1,
      activeOperationId: operationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    const operation: OperationDocument = {
      workspaceId: input.workspaceId, hubId, command: "create", state: "accepted", requestId: input.requestId,
      actorUid: principal.uid, generation: 1, correlationId, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.create(db.doc(paths.workspaceHub(input.workspaceId, hubId)), hub);
    transaction.create(db.doc(paths.operation(input.workspaceId, hubId, operationId)), operation);
    transaction.create(receiptRef, {payloadHash: hashPayload(input), operationId, correlationId, actorUid: principal.uid, createdAt: FieldValue.serverTimestamp()});
    transaction.set(usageRef, {provisionedHubs: usage.provisionedHubs + 1, reservedRunningHubs: usage.reservedRunningHubs, updatedAt: FieldValue.serverTimestamp()});
    transaction.set(platformUsageRef, {provisionedHubs: platformUsage.provisionedHubs + 1, reservedRunningHubs: platformUsage.reservedRunningHubs, updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "create", resourceId: hubId, outcome: "accepted", correlationId});
    return {accepted: true, operationId, correlationId};
  });
}

function hashReceipt(uid: string, workspaceId: string, hubId: string, action: string, requestId: string): string {
  return createHash("sha256").update(`${uid}:${workspaceId}:${hubId}:${action}:${requestId}`).digest("hex");
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function timestampMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") return value.toMillis();
  return 0;
}
