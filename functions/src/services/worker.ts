import {randomUUID} from "node:crypto";
import {FieldPath, FieldValue, db, Timestamp} from "../firebase.js";
import type {HubDocument, JobOutboxDocument, OperationDocument, OwnedHubResource, PlatformUsageDocument, ProviderObservation, WorkspaceUsageDocument} from "@keel-cloud/contracts";
import {paths} from "../domain/paths.js";
import {AppError, safeMessage} from "../domain/errors.js";
import {getComputeProvider} from "../providers/index.js";
import {verifyHubHealth} from "../providers/health.js";
import {readinessForObservation} from "../domain/lifecycle.js";
import {CONFIG} from "../config.js";
import {computeHubResourceClaims, reserveResourceClaims} from "./resource-claims.js";
import {auditInTransaction} from "../audit/write.js";
import * as logger from "firebase-functions/logger";
import {reconcileMachineJobs} from "./machine-worker.js";

export async function processOutboxJob(jobId: string): Promise<void> {
  const jobRef = db.doc(paths.outbox(jobId));
  const lease = await db.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(jobRef);
    if (!snapshot.exists) return null;
    const job = snapshot.data() as JobOutboxDocument;
    if (job.state === "done") return null;
    if (job.state === "running" && timestampMillis(job.leaseUntil) > Date.now()) return null;
    const leaseId = randomUUID();
    transaction.update(jobRef, {
      state: "running",
      attempts: (job.attempts ?? 0) + 1,
      leaseId,
      leaseUntil: Timestamp.fromMillis(Date.now() + 2 * 60 * 1000),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return {...job, attempts: (job.attempts ?? 0) + 1, leaseId};
  });
  if (!lease) return;
  const heartbeat = setInterval(() => {
    void renewJobLease(jobId, lease.leaseId);
  }, 30_000);
  try {
    await runJob(jobId, lease);
    await finishJob(jobId, lease.leaseId, {state: "done", leaseUntil: FieldValue.delete(), updatedAt: FieldValue.serverTimestamp()});
  } catch (error) {
    const safe = safeMessage(error);
    logger.error("Keel lifecycle job failed", {
      event: "keel.lifecycle_job",
      outcome: "failed",
      jobId,
      workspaceId: lease.workspaceId,
      hubId: lease.hubId,
      operationId: lease.operationId,
      command: lease.command,
      attempts: lease.attempts,
      code: safe.code,
    });
    if (["resource-ownership", "resource-identity-missing"].includes(safe.code)) {
      await markNeedsAttention(lease, jobId, {...safe, correlationId: jobId});
      return;
    }
    const operationAge = await operationAgeMs(lease);
    if (lease.attempts >= 8 || operationAge > CONFIG.operationMaxAgeMs) {
      await markNeedsAttention(lease, jobId, {code: "retry-budget-exhausted", message: safe.message, correlationId: jobId});
    } else {
      await finishJob(jobId, lease.leaseId, {state: "retry", leaseUntil: FieldValue.delete(), availableAt: Timestamp.fromMillis(Date.now() + retryDelay(lease.attempts)), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
    }
    throw error;
  } finally {
    clearInterval(heartbeat);
  }
}

async function markNeedsAttention(job: JobOutboxDocument, jobId: string, safe: {code: string; message: string; correlationId: string}): Promise<void> {
  logger.error("Keel lifecycle job needs attention", {
    event: "keel.needs_attention",
    jobId,
    workspaceId: job.workspaceId,
    hubId: job.hubId,
    operationId: job.operationId,
    command: job.command,
    code: safe.code,
  });
  const jobRef = db.doc(paths.outbox(jobId));
  const hubRef = db.doc(paths.workspaceHub(job.workspaceId, job.hubId));
  const operationRef = db.doc(paths.operation(job.workspaceId, job.hubId, job.operationId));
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot] = await Promise.all([transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef)]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId) return;
    if (operationSnapshot.exists && (operationSnapshot.data() as OperationDocument).state !== "superseded") {
      transaction.update(operationRef, {state: "needs_attention", safeError: safe, updatedAt: FieldValue.serverTimestamp()});
    }
    if (hubSnapshot.exists && (hubSnapshot.data() as HubDocument).activeOperationId === job.operationId &&
      (hubSnapshot.data() as HubDocument).generation === job.generation) {
      transaction.update(hubRef, {workflowState: "needs_attention", activeOperationId: FieldValue.delete(), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
    }
  });
  await finishJob(jobId, job.leaseId, {state: "done", leaseUntil: FieldValue.delete(), lastSafeError: safe, updatedAt: FieldValue.serverTimestamp()});
}

export async function reconcileDueJobs(limit = 100): Promise<number> {
  const batchSize = Math.max(1, Math.ceil(limit / 3));
  const now = Timestamp.now();
  const [pendingSnapshot, retrySnapshot, runningSnapshot] = await Promise.all([
    db.collection("jobOutbox").where("state", "==", "pending").orderBy("createdAt").limit(batchSize).get(),
    db.collection("jobOutbox").where("state", "==", "retry").where("availableAt", "<=", now).orderBy("availableAt").limit(batchSize).get(),
    db.collection("jobOutbox").where("state", "==", "running").where("leaseUntil", "<=", now).orderBy("leaseUntil").limit(batchSize).get(),
  ]);
  const dueJobs = [...pendingSnapshot.docs, ...retrySnapshot.docs, ...runningSnapshot.docs]
    .sort((left, right) => timestampMillis(left.data().createdAt) - timestampMillis(right.data().createdAt))
    .slice(0, limit);
  let processed = 0;
  for (const doc of dueJobs) {
    const data = doc.data() as JobOutboxDocument & {availableAt?: Timestamp};
    if (data.availableAt && data.availableAt.toMillis() > Date.now()) continue;
    if (data.state === "running" && timestampMillis(data.leaseUntil) > Date.now()) continue;
    try {
      await processOutboxJob(doc.id);
      processed += 1;
    } catch {
      // The job retains a safe retry state; the next scheduled reconciliation will retry it.
    }
  }
  const machineProcessed = await reconcileMachineJobs(Math.max(0, limit - processed));
  return processed + machineProcessed + await reconcileManagedHubs(Math.max(0, limit - processed - machineProcessed));
}

async function reconcileManagedHubs(limit: number): Promise<number> {
  if (limit <= 0) return 0;
  let reconciled = 0;
  let cursor: FirebaseFirestore.QueryDocumentSnapshot | undefined;
  const pageSize = Math.max(10, Math.min(50, limit));
  const scanBudget = Math.max(limit, limit * 5);
  let scanned = 0;
  while (reconciled < limit && scanned < scanBudget) {
    let query = db.collectionGroup("hubs").orderBy(FieldPath.documentId()).limit(Math.min(pageSize, scanBudget - scanned));
    if (cursor) query = query.startAfter(cursor);
    const snapshot = await query.get();
    if (snapshot.empty) break;
    for (const hubSnapshot of snapshot.docs) {
      cursor = hubSnapshot;
      scanned += 1;
      const hub = hubSnapshot.data() as HubDocument;
      if (!hub.workspaceId || hub.activeOperationId || Date.now() - timestampMillis(hub.lastCheckedAt) < CONFIG.observationFreshnessMs / 2) continue;
      const resourceSnapshot = await db.doc(paths.resource(hubSnapshot.id)).get();
      if (!resourceSnapshot.exists) {
        await recordManagedDrift(hubSnapshot.ref, hub, null, {observedState: "missing", rawStatus: "RESOURCE_IDENTITY_MISSING", ready: false, healthMessage: "The managed resource identity is missing; explicit repair is required."});
        reconciled += 1;
        if (reconciled >= limit) break;
        continue;
      }
      const resource = resourceSnapshot.data() as OwnedHubResource;
      if (resource.workspaceId !== hub.workspaceId || resource.hubId !== hubSnapshot.id) {
        await recordManagedDrift(hubSnapshot.ref, hub, resource, {observedState: "error", rawStatus: "OWNERSHIP_MISMATCH", ready: false, healthMessage: "The managed resource identity does not match the Hub."});
        reconciled += 1;
        if (reconciled >= limit) break;
        continue;
      }
      try {
        const provider = getComputeProvider();
        const observation = await provider.observe(resource);
        assertManagedObservation(resource, observation);
        const health = observation.observedState === "running" ? await verifyHubHealth(resource) : {ready: false, message: "Hub is not running."};
        await recordManagedDrift(hubSnapshot.ref, hub, resource, enrichHealthObservation(observation, health));
        reconciled += 1;
      } catch (error) {
        const safe = safeMessage(error);
        await recordManagedDrift(hubSnapshot.ref, hub, resource, {observedState: "error", rawStatus: "RECONCILIATION_ERROR", ready: false, healthMessage: safe.message});
        reconciled += 1;
      }
      if (reconciled >= limit || scanned >= scanBudget) break;
    }
    if (snapshot.size < pageSize || scanned >= scanBudget) break;
  }
  return reconciled;
}

async function recordManagedDrift(
  hubRef: FirebaseFirestore.DocumentReference,
  previousHub: HubDocument,
  resource: OwnedHubResource | null,
  observation: ProviderObservation,
): Promise<void> {
  const usageRef = db.doc(paths.usage(previousHub.workspaceId));
  const platformUsageRef = db.doc(paths.platformUsage());
  await db.runTransaction(async (transaction) => {
    const [hubSnapshot, resourceSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([
      transaction.get(hubRef), resource ? transaction.get(db.doc(paths.resource(resource.hubId))) : Promise.resolve(null), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    if (!hubSnapshot.exists) return;
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.activeOperationId) return;
    if (hub.generation !== previousHub.generation) return;
    const shouldRelease = ["stopped", "missing"].includes(observation.observedState) && hub.runningReservation === true;
    const shouldReserve = observation.observedState === "running" && hub.runningReservation !== true;
    const reservationDelta = shouldReserve ? 1 : shouldRelease ? -1 : 0;
    const safeError = observation.observedState === "error" || (observation.observedState === "running" && !observation.ready && observation.registrationClosed !== false) ? {
      code: observation.observedState === "error" ? "resource-drift" : "health-check",
      message: observation.healthMessage ?? "Managed Hub state requires attention.",
      correlationId: hubRef.id,
    } : undefined;
    if (safeError || observation.observedState === "missing") {
      logger.warn("Keel managed Hub drift observed", {
        event: "keel.resource_drift",
        workspaceId: previousHub.workspaceId,
        hubId: hubRef.id,
        observedState: observation.observedState,
        code: safeError?.code ?? "resource-missing",
      });
    }
    transaction.update(hubRef, {
      observedState: observation.observedState,
      readiness: readinessForObservation(observation.observedState, observation.ready),
      ...(observation.registrationClosed === undefined ? {} : {registrationClosed: observation.registrationClosed}),
      workflowState: observation.observedState === "missing" || observation.observedState === "error" ? "needs_attention" : hub.workflowState,
      lastCheckedAt: FieldValue.serverTimestamp(),
      observationAgeSeconds: 0,
      ...(safeError ? {lastSafeError: safeError} : {lastSafeError: FieldValue.delete()}),
      ...(reservationDelta ? {runningReservation: shouldReserve} : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (reservationDelta) {
      const usage = usageSnapshot.exists ? usageSnapshot.data() as WorkspaceUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
      const platformUsage = platformSnapshot.exists ? platformSnapshot.data() as PlatformUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
      transaction.set(usageRef, {...usage, reservedRunningHubs: Math.max(0, usage.reservedRunningHubs + reservationDelta), updatedAt: FieldValue.serverTimestamp()});
      transaction.set(platformUsageRef, {...platformUsage, reservedRunningHubs: Math.max(0, platformUsage.reservedRunningHubs + reservationDelta), updatedAt: FieldValue.serverTimestamp()});
    }
    auditInTransaction(transaction, previousHub.workspaceId, {actorUid: "system:reconcile", action: "reconcile_hub", resourceId: hubRef.id, outcome: safeError ? "failed" : "succeeded", correlationId: hubRef.id});
    void resourceSnapshot;
  });
}

async function runJob(jobId: string, job: JobOutboxDocument): Promise<void> {
  const hubRef = db.doc(paths.workspaceHub(job.workspaceId, job.hubId));
  const operationRef = db.doc(paths.operation(job.workspaceId, job.hubId, job.operationId));
  const [hubSnapshot, operationSnapshot, resourceSnapshot] = await Promise.all([
    hubRef.get(), operationRef.get(), db.doc(paths.resource(job.hubId)).get(),
  ]);
  if (!hubSnapshot.exists || !operationSnapshot.exists) throw new AppError("not-found", "Lifecycle records are incomplete.");
  const hub = hubSnapshot.data() as HubDocument;
  const operation = operationSnapshot.data() as OperationDocument;
  if (["create", "start", "stop", "refresh"].includes(job.command)) {
    const membershipSnapshot = await db.doc(paths.workspaceMember(job.workspaceId, operation.actorUid)).get();
    if (!membershipSnapshot.exists || (membershipSnapshot.data() as {status?: string}).status !== "active") {
      await cancelRevokedJob(jobId, job, hubRef, operationRef);
      return;
    }
  }
  if (job.command !== "refresh" && (hub.generation !== job.generation || hub.activeOperationId !== job.operationId)) return;
  if (job.command === "start" && hub.desiredState !== "running") return;
  if (job.command === "stop" && hub.desiredState !== "stopped") return;

  if (job.command === "create") {
    await runProvision(jobId, job, hub, operationRef, hubRef, resourceSnapshot.exists ? resourceSnapshot.data() as OwnedHubResource : null);
    return;
  }
  if (!resourceSnapshot.exists) {
    if (job.command === "stop") {
      await recordObservation(hubRef, {observedState: "stopped", rawStatus: "NOT_PROVISIONED", ready: false, healthMessage: "Hub provisioning was stopped before a VM was created."}, false, false, job);
      await completeOperation(hubRef, operationRef, job, "succeeded");
      return;
    }
    throw new AppError("resource-identity-missing", "The managed resource identity is missing; mutation is blocked until repaired.");
  }
  const resource = resourceSnapshot.data() as OwnedHubResource;
  const provider = getComputeProvider();
  if (job.command === "refresh") {
    const observation = await provider.observe(resource);
    assertManagedObservation(resource, observation);
    const health = observation.observedState === "running" ? await verifyHubHealth(resource) : {ready: false, message: "Hub is not running."};
    const recorded = await recordObservation(hubRef, enrichHealthObservation(observation, health), false, observation.observedState === "running", job, false);
    if (!recorded) return;
    await completeRefreshOperation(hubRef, operationRef, job);
    return;
  }
  const preflight = await provider.observe(resource);
  assertManagedObservation(resource, preflight);
  if (job.command === "stop" && preflight.observedState === "stopped") {
    await recordObservation(hubRef, preflight, false, false, job);
    await completeOperation(hubRef, operationRef, job, "succeeded");
    return;
  }
  if (job.command === "start" && preflight.observedState === "running") {
    const health = await verifyHubHealth(resource);
    const serviceReady = preflight.ready && health.ready;
    const enriched = enrichHealthObservation(preflight, health);
    const setupWorkflow = hub.workflowState === "awaiting_owner_setup";
    const recorded = await recordObservation(hubRef, enriched, true, !setupWorkflow || !serviceReady, job);
    if (!recorded) return;
    if (enriched.ready || (setupWorkflow && serviceReady)) {
      await completeOperation(hubRef, operationRef, job, "succeeded");
    } else if (Date.now() - timestampMillis(operation.createdAt) > CONFIG.operationMaxAgeMs) {
      await completeOperation(hubRef, operationRef, job, "failed", {code: "operation-timeout", message: "The running Hub did not pass HTTPS readiness before the operation timeout.", correlationId: operation.correlationId});
    } else {
      throw new AppError("not-ready", enriched.healthMessage ?? "The running Hub has not reached readiness yet.");
    }
    return;
  }
  const providerOperation = operation.providerOperationId ? null : job.command === "start" ? await provider.start(resource, operation.correlationId) : await provider.stop(resource, operation.correlationId);
  if (providerOperation) {
    const persisted = await persistProviderOperation(hubRef, operationRef, job, providerOperation);
    if (!persisted) return;
    if (providerOperation.status === "pending") throw new AppError("provider-pending", "The provider accepted the lifecycle request and is still processing it.");
  } else if (operation.providerOperationResolved !== true) {
    const providerStatus = await provider.getOperation({provider: resource.provider, operationId: operation.providerOperationId as string, zone: resource.zone, projectId: resource.projectId});
    if (providerStatus.status === "error") throw new AppError("provider-error", providerStatus.error ?? "The provider lifecycle operation failed.");
    if (providerStatus.status === "pending") throw new AppError("provider-pending", "The provider lifecycle request is still processing.");
    if (!await markProviderOperationResolved(hubRef, operationRef, job)) return;
  }
  const observation = await provider.observe(resource);
  const health = observation.observedState === "running" ? await verifyHubHealth(resource) : {ready: false, message: "Hub is not running."};
  const serviceReady = observation.ready && health.ready;
  const enriched = enrichHealthObservation(observation, health);
  const setupWorkflow = hub.workflowState === "awaiting_owner_setup";
  const recorded = await recordObservation(hubRef, enriched, job.command === "start", job.command === "start" && (!setupWorkflow || !serviceReady), job);
  if (!recorded) return;
  if (job.command === "start" && enriched.observedState === "running" && (enriched.ready || (setupWorkflow && serviceReady))) {
    await completeOperation(hubRef, operationRef, job, "succeeded");
  } else if (job.command === "stop" && enriched.observedState === "stopped") {
    await completeOperation(hubRef, operationRef, job, "succeeded");
  } else if (Date.now() - timestampMillis(operation.createdAt) > CONFIG.operationMaxAgeMs) {
    await completeOperation(hubRef, operationRef, job, "failed", {code: "operation-timeout", message: "The provider did not reach the requested state before the operation timeout.", correlationId: operation.correlationId});
  } else {
    throw new AppError("not-ready", enriched.healthMessage ?? "The Hub has not reached the requested state yet.");
  }
}

function assertManagedObservation(resource: OwnedHubResource, observation: ProviderObservation): void {
  if (observation.observedState === "error" || observation.observedState === "missing") {
    throw new AppError("resource-ownership", observation.healthMessage ?? "The managed resource could not be verified; mutation is blocked.");
  }
  if (resource.provider === "compute-engine" && !resource.instanceNumericId) {
    throw new AppError("resource-identity-missing", "The managed Compute instance identity is missing; mutation is blocked until adoption or repair records it.");
  }
  if (resource.instanceNumericId && observation.instanceNumericId && resource.instanceNumericId !== observation.instanceNumericId) {
    throw new AppError("resource-ownership", "The provider numeric instance identity does not match the recorded resource.");
  }
  if (resource.provider === "compute-engine" && !observation.instanceNumericId) {
    throw new AppError("resource-identity-missing", "Compute Engine did not return a numeric instance identity; mutation is blocked.");
  }
}

function enrichHealthObservation(
  observation: ProviderObservation,
  health: {ready: boolean; registrationClosed?: boolean; message: string},
): ProviderObservation {
  return {
    ...observation,
    ready: observation.ready && health.ready && health.registrationClosed === true,
    ...(health.registrationClosed === undefined ? {} : {registrationClosed: health.registrationClosed}),
    healthMessage: health.message,
  };
}

async function cancelRevokedJob(
  jobId: string,
  job: JobOutboxDocument,
  hubRef: FirebaseFirestore.DocumentReference,
  operationRef: FirebaseFirestore.DocumentReference,
): Promise<void> {
  const jobRef = db.doc(paths.outbox(jobId));
  const usageRef = db.doc(paths.usage(job.workspaceId));
  const platformUsageRef = db.doc(paths.platformUsage());
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([
      transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists || !operationSnapshot.exists) return;
    const hub = hubSnapshot.data() as HubDocument;
    transaction.update(operationRef, {
      state: "superseded",
      safeError: {code: "membership-revoked", message: "The initiating workspace membership was revoked before this command ran.", correlationId: operationRef.id},
      completedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (hub.activeOperationId === job.operationId) {
      transaction.update(hubRef, {
        ...(job.command === "start" ? {desiredState: "stopped"} : {}),
        ...(job.command === "create" ? {workflowState: "needs_attention"} : {}),
        activeOperationId: FieldValue.delete(),
        lastSafeError: {code: "membership-revoked", message: "The initiating workspace membership was revoked before this command ran.", correlationId: operationRef.id},
        updatedAt: FieldValue.serverTimestamp(),
      });
      if (job.command === "start" && hub.runningReservation) {
        const usage = usageSnapshot.exists ? usageSnapshot.data() as WorkspaceUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
        const platformUsage = platformSnapshot.exists ? platformSnapshot.data() as PlatformUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
        transaction.update(hubRef, {runningReservation: false});
        transaction.set(usageRef, {...usage, reservedRunningHubs: Math.max(0, usage.reservedRunningHubs - 1), updatedAt: FieldValue.serverTimestamp()});
        transaction.set(platformUsageRef, {...platformUsage, reservedRunningHubs: Math.max(0, platformUsage.reservedRunningHubs - 1), updatedAt: FieldValue.serverTimestamp()});
      }
    }
  });
}

async function runProvision(
  jobId: string,
  job: JobOutboxDocument,
  hub: HubDocument,
  operationRef: FirebaseFirestore.DocumentReference,
  hubRef: FirebaseFirestore.DocumentReference,
  existingResource: OwnedHubResource | null,
): Promise<void> {
  const provider = getComputeProvider();
  const spec = {
    workspaceId: job.workspaceId,
    hubId: job.hubId,
    name: hub.name,
    presetId: hub.presetId,
    projectId: CONFIG.projectId,
    zone: CONFIG.defaultZone,
    region: CONFIG.defaultRegion,
    hostname: hub.hostname ?? "",
    canonicalUrl: hub.canonicalUrl ?? "",
    image: CONFIG.allowedImage,
    network: CONFIG.network,
    ...(CONFIG.subnetwork ? {subnetwork: CONFIG.subnetwork} : {}),
  } as const;
  if (!spec.hostname || !spec.canonicalUrl) throw new AppError("failed-precondition", "Assign and verify a Hub domain before provisioning.");
  if (CONFIG.provider === "compute-engine" && !existingResource) {
    const reserved = await db.runTransaction(async (transaction) => {
      const [jobSnapshot, hubSnapshot] = await Promise.all([
        transaction.get(db.doc(paths.outbox(jobId))), transaction.get(hubRef),
      ]);
      if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists) return false;
      const currentHub = hubSnapshot.data() as HubDocument;
      if (currentHub.generation !== job.generation || currentHub.activeOperationId !== job.operationId) return false;
      await reserveResourceClaims(transaction, computeHubResourceClaims(spec.projectId, spec.zone, spec.region, job.hubId), job.workspaceId, job.hubId);
      return true;
    });
    if (!reserved) return;
  }
  const provisioningComplete = existingResource?.provisioningStep === "stopped";
  const result = provisioningComplete ? null : await provider.provision(spec, job.operationId, (progress) => persistProvisioningProgress(jobId, job, hubRef, progress));
  const resource = result?.resource ?? existingResource ?? (await db.doc(paths.resource(job.hubId)).get()).data() as OwnedHubResource;
  if (!resource) throw new AppError("resource-identity-missing", "The managed resource identity is missing; provisioning cannot be finalized.");
  const observation = await provider.observe(resource);
  assertManagedObservation(resource, observation);
  await db.runTransaction(async (transaction) => {
    const [currentHubSnapshot, currentResourceSnapshot] = await Promise.all([
      transaction.get(hubRef),
      transaction.get(db.doc(paths.resource(job.hubId))),
    ]);
    if (!currentHubSnapshot.exists) throw new AppError("not-found", "The Hub disappeared during provisioning.");
    if (!result && !currentResourceSnapshot.exists) throw new AppError("resource-identity-missing", "The managed resource identity is missing; provisioning cannot be finalized.");
    if (result) {
      transaction.set(db.doc(paths.resource(job.hubId)), {...result.resource, provisioningStep: "stopped", updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    }
    const currentHub = currentHubSnapshot.data() as HubDocument;
    const staticIp = result?.resource.staticIp ?? (currentResourceSnapshot.data() as OwnedHubResource | undefined)?.staticIp;
    if (currentHub.generation !== job.generation || currentHub.activeOperationId !== job.operationId) return;
    const domainVerified = currentHub.domainStatus === "verified";
    transaction.update(hubRef, {
      ...(result ? {canonicalUrl: result.resource.canonicalUrl, staticIp: result.resource.staticIp} : {}),
      workflowState: domainVerified ? "awaiting_owner_setup" : "dns_setup_pending",
      domainStatus: currentHub.domainStatus,
      observedState: observation.observedState,
      readiness: readinessForObservation(observation.observedState, false),
      dnsInstructions: currentHub.hostname && staticIp ? currentHub.dnsInstructions ?? aRecordInstructions(currentHub.hostname, staticIp) : currentHub.dnsInstructions,
      activeOperationId: FieldValue.delete(),
      ...(domainVerified ? {ownerSetupInstructions: ownerSetupInstructions(result?.resource ?? currentResourceSnapshot.data() as OwnedHubResource)} : {ownerSetupInstructions: FieldValue.delete()}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    transaction.update(operationRef, {state: "succeeded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  });
}

async function persistProvisioningProgress(
  jobId: string,
  job: JobOutboxDocument,
  hubRef: FirebaseFirestore.DocumentReference,
  progress: import("@keel-cloud/contracts").ProviderProvisioningProgress,
): Promise<void> {
  const jobRef = db.doc(paths.outbox(jobId));
  const resourceRef = db.doc(paths.resource(job.hubId));
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot] = await Promise.all([transaction.get(jobRef), transaction.get(hubRef)]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId) {
      throw new AppError("stale-operation", "The provisioning worker lease is no longer valid.");
    }
    const currentHub = hubSnapshot.exists ? hubSnapshot.data() as HubDocument : null;
    transaction.set(resourceRef, {...progress.resource, provisioningStep: progress.step, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    transaction.update(jobRef, {provisioningStep: progress.step, updatedAt: FieldValue.serverTimestamp()});
    if (currentHub?.generation === job.generation && currentHub.activeOperationId === job.operationId) {
      transaction.update(hubRef, {
        ...(progress.resource.staticIp ? {staticIp: progress.resource.staticIp} : {}),
        ...(progress.resource.staticIp && currentHub.hostname ? {dnsInstructions: currentHub.dnsInstructions ?? aRecordInstructions(currentHub.hostname, progress.resource.staticIp)} : {}),
        updatedAt: FieldValue.serverTimestamp(),
      });
    }
  });
}

function aRecordInstructions(hostname: string, staticIp: string): string {
  const mapacheLabel = hostname.endsWith(".mapache.tools") ? hostname.slice(0, -".mapache.tools".length) : undefined;
  const providerHint = mapacheLabel ? ` For Squarespace's mapache.tools DNS editor, use A host/name "${mapacheLabel}"; do not enter "mapache.tools" again.` : "";
  return `Add an A record at ${hostname} pointing to ${staticIp}.${providerHint} Leave any unrelated portal CNAME unchanged. Return here and choose Verify DNS.`;
}

function ownerSetupInstructions(resource: OwnedHubResource): string {
  const tunnel = `gcloud compute ssh ${resource.instanceName} --project=${resource.projectId} --zone=${resource.zone} --tunnel-through-iap -- -N -L 18790:127.0.0.1:8790`;
  const closeRegistration = `gcloud compute ssh ${resource.instanceName} --project=${resource.projectId} --zone=${resource.zone} --tunnel-through-iap --command='sudo -u keel env HOME=/var/lib/keel-hub keel hub restart --allow-registration=false'`;
  return [
    "Protected setup is ready. The Hub is intentionally reachable only through an IAP tunnel until the first Keel owner is created and registration is closed.",
    "1. An owner or admin clicks Start Hub here.",
    `2. From a workstation with gcloud access, run: ${tunnel}`,
    "3. Keep that command running and open http://127.0.0.1:18790 in the same workstation. Create the first Keel owner account.",
    `4. In a second terminal, close registration with: ${closeRegistration}`,
    "5. Return here and choose Verify owner setup. Do not expose TCP port 8790 or enable public registration.",
  ].join("\n");
}

async function recordObservation(
  hubRef: FirebaseFirestore.DocumentReference,
  observation: ProviderObservation,
  includeStartedAt: boolean,
  recordHealthFailure: boolean,
  fence?: JobOutboxDocument,
  requireActiveOperation = true,
): Promise<boolean> {
  const shouldRecordError = recordHealthFailure && !observation.ready && observation.registrationClosed !== false;
  return db.runTransaction(async (transaction) => {
    const [snapshot, jobSnapshot] = await Promise.all([
      transaction.get(hubRef),
      fence ? transaction.get(db.doc(paths.outbox(outboxIdForJob(fence)))) : Promise.resolve(null),
    ]);
    if (!snapshot.exists) return false;
    const hub = snapshot.data() as HubDocument;
    if (fence && (!jobSnapshot?.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== fence.leaseId || hub.generation !== fence.generation || (requireActiveOperation && hub.activeOperationId !== fence.operationId))) return false;
    transaction.update(hubRef, {
      observedState: observation.observedState,
      readiness: readinessForObservation(observation.observedState, observation.ready),
      ...(observation.registrationClosed === undefined ? {} : {registrationClosed: observation.registrationClosed}),
      lastCheckedAt: FieldValue.serverTimestamp(),
      observationAgeSeconds: 0,
      ...(includeStartedAt && observation.observedState === "running" && !hub.startedAt ? {startedAt: FieldValue.serverTimestamp()} : {}),
      ...(shouldRecordError ? {lastSafeError: {code: "health-check", message: observation.healthMessage ?? "Hub readiness has not been verified.", correlationId: hubRef.id}} : {lastSafeError: FieldValue.delete()}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

async function completeOperation(
  hubRef: FirebaseFirestore.DocumentReference,
  operationRef: FirebaseFirestore.DocumentReference,
  job: JobOutboxDocument,
  state: "succeeded" | "failed",
  safeError?: {code: string; message: string; correlationId: string},
): Promise<void> {
  const jobRef = db.doc(paths.outbox(outboxIdForJob(job)));
  const usageRef = db.doc(paths.usage(job.workspaceId));
  const platformUsageRef = db.doc(paths.platformUsage());
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot, usageSnapshot, platformSnapshot] = await Promise.all([
      transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef), transaction.get(usageRef), transaction.get(platformUsageRef),
    ]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists || !operationSnapshot.exists) return;
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.activeOperationId !== job.operationId || hub.generation !== job.generation) return;
    transaction.update(operationRef, {state, ...(safeError ? {safeError} : {}), completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    const shouldRelease = job.command === "stop" && hub.runningReservation === true;
    transaction.update(hubRef, {activeOperationId: FieldValue.delete(), ...(shouldRelease ? {runningReservation: false} : {}), ...(safeError ? {lastSafeError: safeError} : {}), updatedAt: FieldValue.serverTimestamp()});
    if (shouldRelease) {
      const usage = usageSnapshot.exists ? usageSnapshot.data() as WorkspaceUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
      const platformUsage = platformSnapshot.exists ? platformSnapshot.data() as PlatformUsageDocument : {provisionedHubs: 0, reservedRunningHubs: 0};
      transaction.set(usageRef, {...usage, reservedRunningHubs: Math.max(0, usage.reservedRunningHubs - 1), updatedAt: FieldValue.serverTimestamp()});
      transaction.set(platformUsageRef, {...platformUsage, reservedRunningHubs: Math.max(0, platformUsage.reservedRunningHubs - 1), updatedAt: FieldValue.serverTimestamp()});
    }
  });
}

async function completeRefreshOperation(
  hubRef: FirebaseFirestore.DocumentReference,
  operationRef: FirebaseFirestore.DocumentReference,
  job: JobOutboxDocument,
): Promise<void> {
  const jobRef = db.doc(paths.outbox(outboxIdForJob(job)));
  await db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot] = await Promise.all([
      transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef),
    ]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists || !operationSnapshot.exists) return;
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.generation !== job.generation) return;
    transaction.update(operationRef, {state: "succeeded", completedAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  });
}

async function persistProviderOperation(
  hubRef: FirebaseFirestore.DocumentReference,
  operationRef: FirebaseFirestore.DocumentReference,
  job: JobOutboxDocument,
  providerOperation: {ref: {operationId: string}; status: "pending" | "done"},
): Promise<boolean> {
  const jobRef = db.doc(paths.outbox(outboxIdForJob(job)));
  return db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot] = await Promise.all([
      transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef),
    ]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists || !operationSnapshot.exists) return false;
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.generation !== job.generation || hub.activeOperationId !== job.operationId) return false;
    transaction.update(operationRef, {
      state: providerOperation.status === "done" ? "checking" : "submitted",
      providerOperationId: providerOperation.ref.operationId,
      providerOperationResolved: providerOperation.status === "done",
      updatedAt: FieldValue.serverTimestamp(),
    });
    return true;
  });
}

async function markProviderOperationResolved(
  hubRef: FirebaseFirestore.DocumentReference,
  operationRef: FirebaseFirestore.DocumentReference,
  job: JobOutboxDocument,
): Promise<boolean> {
  const jobRef = db.doc(paths.outbox(outboxIdForJob(job)));
  return db.runTransaction(async (transaction) => {
    const [jobSnapshot, hubSnapshot, operationSnapshot] = await Promise.all([
      transaction.get(jobRef), transaction.get(hubRef), transaction.get(operationRef),
    ]);
    if (!jobSnapshot.exists || (jobSnapshot.data() as JobOutboxDocument).leaseId !== job.leaseId || !hubSnapshot.exists || !operationSnapshot.exists) return false;
    const hub = hubSnapshot.data() as HubDocument;
    if (hub.generation !== job.generation || hub.activeOperationId !== job.operationId) return false;
    transaction.update(operationRef, {state: "checking", providerOperationResolved: true, updatedAt: FieldValue.serverTimestamp()});
    return true;
  });
}

async function finishJob(jobId: string, leaseId: string | undefined, update: Record<string, unknown>): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const ref = db.doc(paths.outbox(jobId));
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists || (snapshot.data() as JobOutboxDocument).leaseId !== leaseId) return false;
    transaction.update(ref, update);
    return true;
  });
}

async function renewJobLease(jobId: string, leaseId: string | undefined): Promise<boolean> {
  return db.runTransaction(async (transaction) => {
    const ref = db.doc(paths.outbox(jobId));
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists) return false;
    const job = snapshot.data() as JobOutboxDocument;
    if (job.state !== "running" || job.leaseId !== leaseId) return false;
    transaction.update(ref, {leaseUntil: Timestamp.fromMillis(Date.now() + 2 * 60 * 1000), updatedAt: FieldValue.serverTimestamp()});
    return true;
  });
}

function outboxIdForJob(job: Pick<JobOutboxDocument, "command" | "hubId" | "operationId">): string {
  return job.command === "create" ? `create-${job.hubId}` : job.operationId;
}

async function operationAgeMs(job: JobOutboxDocument): Promise<number> {
  const snapshot = await db.doc(paths.operation(job.workspaceId, job.hubId, job.operationId)).get();
  return snapshot.exists ? Date.now() - timestampMillis((snapshot.data() as OperationDocument).createdAt) : 0;
}

function retryDelay(attempts: number): number {
  return Math.min(5 * 60 * 1000, 5_000 * Math.pow(2, Math.min(attempts, 6))) + Math.floor(Math.random() * 2_000);
}

function timestampMillis(value: unknown): number {
  if (value && typeof value === "object" && "toMillis" in value && typeof value.toMillis === "function") return value.toMillis();
  return 0;
}
