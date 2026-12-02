import {randomUUID} from "node:crypto";
import {FieldPath, FieldValue, Timestamp, db} from "../firebase.js";
import type {MachineDocument, MachineJobDocument, MachineOperationDocument, OwnedMachineResource, ProviderObservation, MachineProvisioningProgress, MachineUsageDocument} from "@keel-cloud/contracts";
import {paths} from "../domain/paths.js";
import {AppError, safeMessage} from "../domain/errors.js";
import {getMachineProvider} from "../providers/index.js";
import {CONFIG} from "../config.js";
import {machinePresets} from "@keel-cloud/contracts";
import {auditInTransaction} from "../audit/write.js";
import {emptyMachineUsage} from "./machine-commands.js";
import * as logger from "firebase-functions/logger";

export async function processMachineJob(jobId: string): Promise<void> {
  const jobRef = db.doc(paths.machineOutbox(jobId));
  const lease = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(jobRef);
    if (!snapshot.exists) return null;
    const job = snapshot.data() as MachineJobDocument;
    if (job.state === "done" || (job.state === "running" && timestampMillis(job.leaseUntil) > Date.now())) return null;
    const leaseId = randomUUID();
    transaction.update(jobRef, {state: "running", attempts: (job.attempts ?? 0) + 1, leaseId, leaseUntil: Timestamp.fromMillis(Date.now() + 2 * 60 * 1000), updatedAt: FieldValue.serverTimestamp()});
    return {...job, attempts: (job.attempts ?? 0) + 1, leaseId};
  });
  if (!lease) return;
  const heartbeat = setInterval(() => {
    void renewMachineLease(jobId, lease.leaseId);
  }, 30_000);
  try {
    await runMachineJob(jobId, lease);
    await finishMachineJob(jobId, lease.leaseId, {state: "done", leaseUntil: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
  } catch (error) {
    const safe = safeMessage(error);
    logger.error("Keel machine job failed", {event: "keel.machine_job", jobId, workspaceId: lease.workspaceId, hubId: lease.hubId, machineId: lease.machineId, operationId: lease.operationId, command: lease.command, attempts: lease.attempts, code: safe.code});
    const age = await machineOperationAgeMs(lease);
    if (["resource-ownership", "resource-identity-missing"].includes(safe.code) || lease.attempts >= 8 || age > CONFIG.operationMaxAgeMs) {
      await markMachineNeedsAttention(jobId, lease, {...safe, correlationId: lease.operationId});
    } else {
      await finishMachineJob(jobId, lease.leaseId, {state: "retry", leaseUntil: FieldValue.delete(), availableAt: Timestamp.fromMillis(Date.now() + retryDelay(lease.attempts)), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

export async function reconcileMachineJobs(limit = 50): Promise<number> {
  const now = Timestamp.now();
  const batchSize = Math.max(1, Math.min(50, limit));
  const [pending, retry, running] = await Promise.all([
    db.collection("machineJobOutbox").where("state", "==", "pending").orderBy("createdAt").limit(batchSize).get(),
    db.collection("machineJobOutbox").where("state", "==", "retry").where("availableAt", "<=", now).orderBy("availableAt").limit(batchSize).get(),
    db.collection("machineJobOutbox").where("state", "==", "running").where("leaseUntil", "<=", now).orderBy("leaseUntil").limit(batchSize).get(),
  ]);
  const jobs = [...pending.docs, ...retry.docs, ...running.docs].sort((a, b) => timestampMillis(a.data().createdAt) - timestampMillis(b.data().createdAt)).slice(0, limit);
  let processed = 0;
  for (const job of jobs) {
    const data = job.data() as MachineJobDocument;
    if (data.availableAt && timestampMillis(data.availableAt) > Date.now()) continue;
    if (data.state === "running" && timestampMillis(data.leaseUntil) > Date.now()) continue;
    try {
      await processMachineJob(job.id); processed += 1;
    } catch {/* retained for retry */}
  }
  return processed + await reconcileManagedMachines(Math.max(0, limit - processed));
}

async function reconcileManagedMachines(limit: number): Promise<number> {
  if (limit <= 0) return 0;
  const snapshot = await db.collectionGroup("machines").orderBy(FieldPath.documentId()).limit(Math.max(10, Math.min(50, limit * 5))).get();
  let reconciled = 0;
  for (const machineSnapshot of snapshot.docs) {
    if (reconciled >= limit) break;
    const machine = machineSnapshot.data() as MachineDocument;
    if (!machine.workspaceId || machine.activeOperationId || Date.now() - timestampMillis(machine.lastCheckedAt) < CONFIG.observationFreshnessMs / 2) continue;
    const pathParts = machineSnapshot.ref.path.split("/");
    const hubId = pathParts[3];
    const machineId = pathParts[5];
    if (!hubId || !machineId) continue;
    const resourceSnapshot = await db.doc(paths.machineResource(machineId)).get();
    if (!resourceSnapshot.exists) {
      await recordMachineObservation(machineSnapshot.ref, machine, {machineId, workspaceId: machine.workspaceId, hubId, provider: "mock", projectId: CONFIG.projectId, zone: CONFIG.defaultZone, region: CONFIG.defaultRegion, instanceName: "missing", canonicalUrl: "", labels: {"keel-cloud-managed": "true", "keel-cloud-resource": "machine", "keel-cloud-workspace": machine.workspaceId, "keel-cloud-hub": hubId, "keel-cloud-machine": machineId}}, {observedState: "missing", rawStatus: "RESOURCE_IDENTITY_MISSING", ready: false, healthMessage: "The managed machine resource identity is missing; explicit repair is required."}, {workspaceId: machine.workspaceId, hubId, machineId, operationId: "reconcile", command: "refresh", generation: machine.generation, state: "pending", attempts: 0}, false);
      reconciled += 1;
      continue;
    }
    const resource = resourceSnapshot.data() as OwnedMachineResource;
    try {
      const observation = await getMachineProvider().observe(resource);
      await recordMachineObservation(machineSnapshot.ref, machine, resource, observation, {workspaceId: machine.workspaceId, hubId, machineId, operationId: "reconcile", command: "refresh", generation: machine.generation, state: "pending", attempts: 0}, false);
    } catch (error) {
      await recordMachineObservation(machineSnapshot.ref, machine, resource, {observedState: "error", rawStatus: "RECONCILIATION_ERROR", ready: false, healthMessage: safeMessage(error).message}, {workspaceId: machine.workspaceId, hubId, machineId, operationId: "reconcile", command: "refresh", generation: machine.generation, state: "pending", attempts: 0}, false);
    }
    reconciled += 1;
  }
  return reconciled;
}

async function runMachineJob(jobId: string, job: MachineJobDocument): Promise<void> {
  const machineRef = db.doc(paths.workspaceMachine(job.workspaceId, job.hubId, job.machineId));
  const operationRef = db.doc(paths.machineOperation(job.workspaceId, job.hubId, job.machineId, job.operationId));
  const [machineSnapshot, operationSnapshot, resourceSnapshot] = await Promise.all([machineRef.get(), operationRef.get(), db.doc(paths.machineResource(job.machineId)).get()]);
  if (!machineSnapshot.exists || !operationSnapshot.exists) throw new AppError("not-found", "Machine lifecycle records are incomplete.");
  const machine = machineSnapshot.data() as MachineDocument;
  const operation = operationSnapshot.data() as MachineOperationDocument;
  const membershipSnapshot = await db.doc(paths.workspaceMember(job.workspaceId, operation.actorUid)).get();
  if (!membershipSnapshot.exists || (membershipSnapshot.data() as {status?: string}).status !== "active") {
    await cancelRevokedMachineJob(jobId, job);
    return;
  }
  if (job.command !== "refresh" && (machine.generation !== job.generation || machine.activeOperationId !== job.operationId)) return;
  if (job.command === "start" && machine.desiredState !== "running") return;
  if (job.command === "stop" && machine.desiredState !== "stopped") return;
  const provider = getMachineProvider();
  if (job.command === "create") {
    await runMachineProvision(jobId, job, machineRef, operationRef, machine, resourceSnapshot.exists ? resourceSnapshot.data() as OwnedMachineResource : null);
    return;
  }
  if (!resourceSnapshot.exists) throw new AppError("resource-identity-missing", "The managed machine resource identity is missing; mutation is blocked until repaired.");
  const resource = resourceSnapshot.data() as OwnedMachineResource;
  assertManagedMachine(resource, job);
  if (job.command === "refresh") {
    await recordMachineObservation(machineRef, machine, resource, await provider.observe(resource), job, false);
    await completeMachineRefresh(jobId, job, operationRef);
    return;
  }
  const preflight = await provider.observe(resource);
  assertObservation(resource, preflight);
  if ((job.command === "start" && preflight.observedState === "running") || (job.command === "stop" && preflight.observedState === "stopped")) {
    await recordMachineObservation(machineRef, machine, resource, preflight, job, false);
    await completeMachineOperation(jobId, job, operationRef, machineRef, job.command === "stop");
    return;
  }
  if (operation.providerOperationId && operation.providerOperationResolved !== true) {
    const providerStatus = await provider.getOperation({provider: resource.provider, operationId: operation.providerOperationId, zone: resource.zone, projectId: resource.projectId});
    if (providerStatus.status === "error") throw new AppError("provider-error", providerStatus.error ?? "The provider lifecycle operation failed.");
    if (providerStatus.status === "pending") throw new AppError("provider-pending", "The provider lifecycle operation is still processing.");
    const persisted = await markMachineProviderResolved(jobId, job, operationRef);
    if (!persisted) return;
  } else if (!operation.providerOperationId) {
    const providerOperation = job.command === "start" ? await provider.start(resource, operation.correlationId) : await provider.stop(resource, operation.correlationId);
    const persisted = await persistMachineProviderOperation(jobId, job, operationRef, providerOperation);
    if (!persisted) return;
    if (providerOperation.status === "pending") throw new AppError("provider-pending", "The provider lifecycle operation is still processing.");
  }
  const observation = await provider.observe(resource);
  assertObservation(resource, observation);
  await recordMachineObservation(machineRef, machine, resource, observation, job, true);
  if ((job.command === "start" && observation.observedState === "running") || (job.command === "stop" && observation.observedState === "stopped")) {
    await completeMachineOperation(jobId, job, operationRef, machineRef, job.command === "stop");
  } else {
    throw new AppError("not-ready", "The machine has not reached the requested state yet.");
  }
}

async function runMachineProvision(jobId: string, job: MachineJobDocument, machineRef: FirebaseFirestore.DocumentReference, operationRef: FirebaseFirestore.DocumentReference, machine: MachineDocument, existingResource: OwnedMachineResource | null): Promise<void> {
  const provider = getMachineProvider();
  const spec = {
    workspaceId: job.workspaceId, hubId: job.hubId, machineId: job.machineId, name: machine.name, presetId: machine.presetId,
    machineType: machinePresets[machine.presetId].machineType, projectId: CONFIG.projectId, zone: CONFIG.defaultZone, region: CONFIG.defaultRegion,
    image: CONFIG.allowedImage, network: CONFIG.network, ...(CONFIG.subnetwork ? {subnetwork: CONFIG.subnetwork} : {}), hubUrl: await hubUrl(job.workspaceId, job.hubId), keelRelease: machine.keelRelease,
  } as const;
  let result: {operation: {ref: {operationId: string}; status: "pending" | "done"}; resource: OwnedMachineResource} | null = null;
  if (!existingResource || existingResource.provisioningStep !== "stopped") {
    result = await provider.provision(spec, job.operationId, (progress) => persistMachineProvisioningProgress(jobId, job, progress));
  }
  const resource = result?.resource ?? existingResource ?? (await db.doc(paths.machineResource(job.machineId)).get()).data() as OwnedMachineResource | undefined;
  if (!resource) throw new AppError("resource-identity-missing", "Machine provisioning did not produce a managed resource identity.");
  const observation = await provider.observe(resource);
  assertObservation(resource, observation);
  await db.runTransaction(async (transaction) => {
    const [currentMachineSnapshot, currentOperationSnapshot] = await Promise.all([transaction.get(machineRef), transaction.get(operationRef)]);
    if (!currentMachineSnapshot.exists || !currentOperationSnapshot.exists) throw new AppError("not-found", "Machine disappeared during provisioning.");
    const currentMachine = currentMachineSnapshot.data() as MachineDocument;
    if (currentMachine.generation !== job.generation || currentMachine.activeOperationId !== job.operationId) return;
    transaction.set(db.doc(paths.machineResource(job.machineId)), {...resource, provisioningStep: "stopped", updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    transaction.update(machineRef, {observedState: observation.observedState, lastCheckedAt: FieldValue.serverTimestamp(), observationAgeSeconds: 0, activeOperationId: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
    transaction.update(operationRef, {state: "succeeded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, job.workspaceId, {actorUid: "system:machine-worker", action: "provision_machine", resourceId: job.machineId, outcome: "succeeded", correlationId: job.operationId});
  });
}

async function persistMachineProvisioningProgress(jobId: string, job: MachineJobDocument, progress: MachineProvisioningProgress): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const jobRef = db.doc(paths.machineOutbox(jobId));
    const snapshot = await transaction.get(jobRef);
    if (!snapshot.exists || (snapshot.data() as MachineJobDocument).leaseId !== job.leaseId) throw new AppError("stale-operation", "The machine provisioning lease is no longer valid.");
    transaction.set(db.doc(paths.machineResource(job.machineId)), {...progress.resource, provisioningStep: progress.step, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    transaction.update(jobRef, {provisioningStep: progress.step, updatedAt: FieldValue.serverTimestamp()});
  });
}

async function recordMachineObservation(machineRef: FirebaseFirestore.DocumentReference, previous: MachineDocument, resource: OwnedMachineResource, observation: ProviderObservation, job: MachineJobDocument, setChecking: boolean): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const [machineSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([transaction.get(machineRef), transaction.get(db.doc(paths.machineUsage(previous.workspaceId))), transaction.get(db.doc(paths.platformMachineUsage()))]);
    if (!machineSnapshot.exists) return;
    const current = machineSnapshot.data() as MachineDocument;
    if (job.command !== "refresh" && (current.generation !== job.generation || current.activeOperationId !== job.operationId)) return;
    const shouldRelease = ["stopped", "missing"].includes(observation.observedState) && current.runningReservation === true;
    const shouldReserve = observation.observedState === "running" && current.runningReservation !== true && current.desiredState === "running";
    const delta = shouldReserve ? 1 : shouldRelease ? -1 : 0;
    const safeError = observation.observedState === "error" || observation.observedState === "missing" ? {code: observation.observedState === "error" ? "resource-drift" : "resource-missing", message: observation.healthMessage ?? "Machine state requires attention.", correlationId: machineRef.id} : undefined;
    transaction.update(machineRef, {observedState: observation.observedState, lastCheckedAt: FieldValue.serverTimestamp(), observationAgeSeconds: 0, ...(setChecking ? {} : {}), ...(delta ? {runningReservation: shouldReserve} : {}), ...(safeError ? {lastSafeError: safeError} : {lastSafeError: FieldValue.delete()}), updatedAt: FieldValue.serverTimestamp()});
    if (delta) {
      const usage = usageSnapshot.exists ? usageSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      const platform = platformSnapshot.exists ? platformSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      transaction.set(db.doc(paths.machineUsage(previous.workspaceId)), {...usage, reservedRunningMachines: Math.max(0, usage.reservedRunningMachines + delta), updatedAt: FieldValue.serverTimestamp()});
      transaction.set(db.doc(paths.platformMachineUsage()), {...platform, reservedRunningMachines: Math.max(0, platform.reservedRunningMachines + delta), updatedAt: FieldValue.serverTimestamp()});
    }
    void resource;
  });
}

async function completeMachineOperation(jobId: string, job: MachineJobDocument, operationRef: FirebaseFirestore.DocumentReference, machineRef: FirebaseFirestore.DocumentReference, releaseRunning: boolean): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, machineSnapshot, operationSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(machineRef), transaction.get(operationRef), transaction.get(db.doc(paths.machineUsage(job.workspaceId))), transaction.get(db.doc(paths.platformMachineUsage()))]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !machineSnapshot.exists || !operationSnapshot.exists) return;
    const machine = machineSnapshot.data() as MachineDocument;
    if (machine.activeOperationId !== job.operationId || machine.generation !== job.generation) return;
    const shouldRelease = releaseRunning && machine.runningReservation === true;
    transaction.update(operationRef, {state: "succeeded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.update(machineRef, {activeOperationId: FieldValue.delete(), ...(shouldRelease ? {runningReservation: false} : {}), updatedAt: FieldValue.serverTimestamp()});
    if (shouldRelease) {
      const usage = usageSnapshot.exists ? usageSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      const platform = platformSnapshot.exists ? platformSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      transaction.set(db.doc(paths.machineUsage(job.workspaceId)), {...usage, reservedRunningMachines: Math.max(0, usage.reservedRunningMachines - 1), updatedAt: FieldValue.serverTimestamp()});
      transaction.set(db.doc(paths.platformMachineUsage()), {...platform, reservedRunningMachines: Math.max(0, platform.reservedRunningMachines - 1), updatedAt: FieldValue.serverTimestamp()});
    }
  });
}

async function completeMachineRefresh(jobId: string, job: MachineJobDocument, operationRef: FirebaseFirestore.DocumentReference): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, operationSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(operationRef)]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !operationSnapshot.exists) return;
    transaction.update(operationRef, {state: "succeeded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  });
}

async function persistMachineProviderOperation(jobId: string, job: MachineJobDocument, operationRef: FirebaseFirestore.DocumentReference, providerOperation: {ref: {operationId: string}; status: "pending" | "done"}): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const [jobSnapshot, operationSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(operationRef)]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !operationSnapshot.exists) return false;
    transaction.update(operationRef, {state: providerOperation.status === "done" ? "checking" : "submitted", providerOperationId: providerOperation.ref.operationId, providerOperationResolved: providerOperation.status === "done", updatedAt: FieldValue.serverTimestamp()});
    return true;
  });
}

async function markMachineProviderResolved(jobId: string, job: MachineJobDocument, operationRef: FirebaseFirestore.DocumentReference): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const [jobSnapshot, operationSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(operationRef)]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !operationSnapshot.exists) return false;
    transaction.update(operationRef, {state: "checking", providerOperationResolved: true, updatedAt: FieldValue.serverTimestamp()});
    return true;
  });
}

async function cancelRevokedMachineJob(jobId: string, job: MachineJobDocument): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, machineSnapshot, operationSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(db.doc(paths.workspaceMachine(job.workspaceId, job.hubId, job.machineId))), transaction.get(db.doc(paths.machineOperation(job.workspaceId, job.hubId, job.machineId, job.operationId))), transaction.get(db.doc(paths.machineUsage(job.workspaceId))), transaction.get(db.doc(paths.platformMachineUsage()))]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !machineSnapshot.exists || !operationSnapshot.exists) return;
    const safe = {code: "membership-revoked", message: "The initiating workspace membership was revoked before this command ran.", correlationId: job.operationId};
    transaction.update(operationSnapshot.ref, {state: "superseded", safeError: safe, completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.update(machineSnapshot.ref, {activeOperationId: FieldValue.delete(), ...(job.command === "start" ? {desiredState: "stopped", runningReservation: false} : {}), ...(job.command === "create" ? {lastSafeError: safe} : {}), updatedAt: FieldValue.serverTimestamp()});
    if (job.command === "start" && machineSnapshot.data()?.runningReservation === true) {
      const usage = usageSnapshot.exists ? usageSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      const platform = platformSnapshot.exists ? platformSnapshot.data() as MachineUsageDocument : emptyMachineUsage();
      transaction.set(db.doc(paths.machineUsage(job.workspaceId)), {...usage, reservedRunningMachines: Math.max(0, usage.reservedRunningMachines - 1), updatedAt: FieldValue.serverTimestamp()});
      transaction.set(db.doc(paths.platformMachineUsage()), {...platform, reservedRunningMachines: Math.max(0, platform.reservedRunningMachines - 1), updatedAt: FieldValue.serverTimestamp()});
    }
  });
  await finishMachineJob(jobId, job.leaseId, {state: "done", leaseUntil: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
}

async function markMachineNeedsAttention(jobId: string, job: MachineJobDocument, safe: {code: string; message: string; correlationId: string}): Promise<void> {
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, machineSnapshot, operationSnapshot] = await Promise.all([transaction.get(db.doc(paths.machineOutbox(jobId))), transaction.get(db.doc(paths.workspaceMachine(job.workspaceId, job.hubId, job.machineId))), transaction.get(db.doc(paths.machineOperation(job.workspaceId, job.hubId, job.machineId, job.operationId)))]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as MachineJobDocument).leaseId !== job.leaseId || !machineSnapshot.exists || !operationSnapshot.exists) return;
    transaction.update(operationSnapshot.ref, {state: "needs_attention", safeError: safe, updatedAt: FieldValue.serverTimestamp()});
    transaction.update(machineSnapshot.ref, {activeOperationId: FieldValue.delete(), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
  });
  await finishMachineJob(jobId, job.leaseId, {state: "done", leaseUntil: FieldValue.delete(), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
}

async function finishMachineJob(jobId: string, leaseId: string | undefined, update: Record<string, unknown>): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const ref = db.doc(paths.machineOutbox(jobId)); const snapshot = await transaction.get(ref); if (!snapshot.exists || (snapshot.data() as MachineJobDocument).leaseId !== leaseId) return false; transaction.update(ref, update); return true;
  });
}
async function renewMachineLease(jobId: string, leaseId: string | undefined): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const ref = db.doc(paths.machineOutbox(jobId)); const snapshot = await transaction.get(ref); if (!snapshot.exists) return false; const job = snapshot.data() as MachineJobDocument; if (job.state !== "running" || job.leaseId !== leaseId) return false; transaction.update(ref, {leaseUntil: Timestamp.fromMillis(Date.now() + 2 * 60 * 1000), updatedAt: FieldValue.serverTimestamp()}); return true;
  });
}
async function machineOperationAgeMs(job: MachineJobDocument): Promise<number> {
  const snapshot = await db.doc(paths.machineOperation(job.workspaceId, job.hubId, job.machineId, job.operationId)).get(); return snapshot.exists ? Date.now() - timestampMillis((snapshot.data() as MachineOperationDocument).createdAt) : 0;
}
async function hubUrl(workspaceId: string, hubId: string): Promise<string> {
  const snapshot = await db.doc(paths.workspaceHub(workspaceId, hubId)).get(); const hub = snapshot.data() as MachineDocument & {canonicalUrl?: string}; if (!snapshot.exists || !hub.canonicalUrl) throw new AppError("failed-precondition", "The Hub URL is unavailable; complete Hub setup before provisioning a machine."); return hub.canonicalUrl;
}
function assertManagedMachine(resource: OwnedMachineResource, job?: Pick<MachineJobDocument, "workspaceId" | "hubId" | "machineId">): void {
  if (resource.labels["keel-cloud-managed"] !== "true" || resource.labels["keel-cloud-resource"] !== "machine" || !resource.machineId) throw new AppError("resource-ownership", "Machine ownership could not be verified.");
  if (job && (resource.machineId !== job.machineId || resource.workspaceId !== job.workspaceId || resource.hubId !== job.hubId || resource.labels["keel-cloud-workspace"] !== job.workspaceId || resource.labels["keel-cloud-hub"] !== job.hubId || resource.labels["keel-cloud-machine"] !== job.machineId)) throw new AppError("resource-ownership", "Machine ownership labels do not match the requested workspace and Hub.");
}
function assertObservation(resource: OwnedMachineResource, observation: ProviderObservation): void {
  assertManagedMachine(resource); if (["error", "missing"].includes(observation.observedState)) throw new AppError("resource-ownership", observation.healthMessage ?? "Machine ownership could not be verified."); if (resource.instanceNumericId && observation.instanceNumericId && resource.instanceNumericId !== observation.instanceNumericId) throw new AppError("resource-ownership", "The provider machine identity does not match the recorded resource.");
}
function retryDelay(attempts: number): number {
  return Math.min(5 * 60 * 1000, 5_000 * Math.pow(2, Math.min(attempts, 6))) + Math.floor(Math.random() * 2_000);
}
function timestampMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") return value.toMillis(); return 0;
}
