const {db, FieldValue} = require("../../functions/lib/firebase.js");
const {acceptCreateHub, acceptRefresh, acceptStartStop} = require("../../functions/lib/services/commands.js");
const {acceptSetHubDomain} = require("../../functions/lib/services/domains.js");
const {processOutboxJob, reconcileDueJobs} = require("../../functions/lib/services/worker.js");
const {getMockProvider} = require("../../functions/lib/providers/index.js");
const {paths} = require("../../functions/lib/domain/paths.js");

const ownerA = {uid: "worker-owner-a", email: "worker-a@example.com", emailVerified: true};
const ownerB = {uid: "worker-owner-b", email: "worker-b@example.com", emailVerified: true};
const ownerC = {uid: "worker-owner-c", email: "worker-c@example.com", emailVerified: true};

async function main() {
  await seedWorkspace("workspace-worker-a", ownerA, 0);
  const hubA = await provisionThroughWorker();
  // Console actions must count toward capacity, without changing user intent.
  for (const [state, count] of [["RUNNING", 1], ["RUNNING", 1], ["TERMINATED", 0], ["TERMINATED", 0]]) {
    getMockProvider().setExternalState(hubA, state);
    await db.doc(paths.workspaceHub("workspace-worker-a", hubA)).update({lastCheckedAt: new Date(0)});
    await reconcileDueJobs();
    const hub = (await db.doc(paths.workspaceHub("workspace-worker-a", hubA)).get()).data();
    assert(hub.desiredState === "stopped", "drift must preserve explicit user intent");
    assert(hub.runningReservation === Boolean(count), "drift must track observed running capacity");
    for (const path of [paths.usage("workspace-worker-a"), paths.platformUsage()]) {
      assert((await db.doc(path).get()).data().reservedRunningHubs === count, "repeated drift observations must account for capacity exactly once");
    }
  }

  const firstStart = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-start-1", action: "start",
  });
  await processOutboxJob(firstStart.operationId);
  await assertOperation("workspace-worker-a", hubA, firstStart.operationId, "succeeded");
  assert((await db.doc(paths.workspaceHub("workspace-worker-a", hubA)).get()).data().observedState === "running", "worker start must record the provider observation");

  const stop = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-stop-1", action: "stop", acknowledgeDisruption: true,
  });
  await processOutboxJob(stop.operationId);
  await assertOperation("workspace-worker-a", hubA, stop.operationId, "succeeded");
  const usageAfterStop = (await db.doc(paths.usage("workspace-worker-a")).get()).data();
  assert(usageAfterStop.reservedRunningHubs === 0, "stop completion must release the running reservation exactly once");

  const refresh = await acceptRefresh(ownerA, {workspaceId: "workspace-worker-a", hubId: hubA});
  await processOutboxJob(refresh.operationId);
  await assertOperation("workspace-worker-a", hubA, refresh.operationId, "succeeded");

  const lateStart = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-start-late", action: "start",
  });
  const supersedingStop = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-stop-late", action: "stop", acknowledgeDisruption: true,
  });
  await processOutboxJob(lateStart.operationId);
  await processOutboxJob(supersedingStop.operationId);
  await assertOperation("workspace-worker-a", hubA, lateStart.operationId, "superseded");
  await assertOperation("workspace-worker-a", hubA, supersedingStop.operationId, "succeeded");

  await seedWorkspace("workspace-worker-b", ownerB, 1);
  const provider = getMockProvider();
  const provisioned = await provider.provision({
    workspaceId: "workspace-worker-b", hubId: "hub-worker-b", name: "Worker Hub B", presetId: "e2-small",
    projectId: "demo", zone: "us-central1-a", region: "us-central1", hostname: "hub-worker-b.example.invalid",
    canonicalUrl: "mock://hub-worker-b", image: "test-image", network: "default",
  }, "seed-worker-b");
  await seedReadyHub("workspace-worker-b", "hub-worker-b", provisioned.resource);
  const revokedStart = await acceptStartStop(ownerB, {
    workspaceId: "workspace-worker-b", hubId: "hub-worker-b", requestId: "worker-revoked-start", action: "start",
  });
  await db.doc(paths.workspaceMember("workspace-worker-b", ownerB.uid)).update({status: "revoked"});
  await db.doc(paths.userMembership(ownerB.uid, "workspace-worker-b")).update({status: "revoked"});
  await processOutboxJob(revokedStart.operationId);
  await assertOperation("workspace-worker-b", "hub-worker-b", revokedStart.operationId, "superseded");
  const revokedHub = (await db.doc(paths.workspaceHub("workspace-worker-b", "hub-worker-b")).get()).data();
  assert(!revokedHub.activeOperationId && revokedHub.runningReservation === false, "revocation before provider work must cancel the operation and release its reservation");

  await seedWorkspace("workspace-worker-c", ownerC, 0);
  const revokedCreate = await acceptCreateHub(ownerC, {
    workspaceId: "workspace-worker-c", name: "Revoked Create Hub", presetId: "e2-small", requestId: "worker-revoked-create",
  });
  const revokedCreateHubId = await findLatestHub("workspace-worker-c");
  await acceptSetHubDomain(ownerC, {
    workspaceId: "workspace-worker-c", hubId: revokedCreateHubId, hostname: "hub-worker-c.example.invalid", requestId: "worker-revoked-create-domain",
  });
  await db.doc(paths.workspaceMember("workspace-worker-c", ownerC.uid)).update({status: "revoked"});
  await db.doc(paths.userMembership(ownerC.uid, "workspace-worker-c")).update({status: "revoked"});
  await processOutboxJob(`create-${revokedCreateHubId}`);
  await assertOperation("workspace-worker-c", revokedCreateHubId, revokedCreate.operationId, "superseded");
  const revokedCreateHub = (await db.doc(paths.workspaceHub("workspace-worker-c", revokedCreateHubId)).get()).data();
  assert(!revokedCreateHub.activeOperationId && revokedCreateHub.workflowState === "needs_attention", "revoked create jobs must cancel using the deterministic create job ID");

  const expiredLeaseStart = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-start-expired-lease", action: "start",
  });
  await db.doc(paths.outbox(expiredLeaseStart.operationId)).update({state: "running", leaseId: "stale-worker", leaseUntil: new Date(Date.now() - 1_000)});
  await processOutboxJob(expiredLeaseStart.operationId);
  await assertOperation("workspace-worker-a", hubA, expiredLeaseStart.operationId, "succeeded");
  const expiredLeaseStop = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-stop-after-expired-lease", action: "stop", acknowledgeDisruption: true,
  });
  await processOutboxJob(expiredLeaseStop.operationId);
  await assertOperation("workspace-worker-a", hubA, expiredLeaseStop.operationId, "succeeded");

  const missingResourceStart = await acceptStartStop(ownerA, {
    workspaceId: "workspace-worker-a", hubId: hubA, requestId: "worker-missing-resource", action: "start",
  });
  await db.doc(paths.resource(hubA)).delete();
  await processOutboxJob(missingResourceStart.operationId);
  await assertOperation("workspace-worker-a", hubA, missingResourceStart.operationId, "needs_attention");
  const missingHub = (await db.doc(paths.workspaceHub("workspace-worker-a", hubA)).get()).data();
  assert(missingHub.workflowState === "needs_attention" && !missingHub.activeOperationId, "missing managed resources must fail closed without deleting the Hub record");

  await seedPaginationHubs();
  await reconcileDueJobs();
  const paginatedHub = (await db.doc(paths.workspaceHub("workspace-worker-pagination", "zz-pagination-stale")).get()).data();
  assert(paginatedHub.observedState === "missing" && paginatedHub.workflowState === "needs_attention", "cursor pagination must reach stale Hubs beyond the first managed-Hub page");

  console.log("Worker smoke passed: create/setup, start/stop/refresh, lease recovery, late-result fencing, revocation cancellation, reservation release, missing-resource fail-closed behavior and cursor-paginated drift discovery verified.");
}

async function provisionThroughWorker() {
  const response = await acceptCreateHub(ownerA, {
    workspaceId: "workspace-worker-a", name: "Worker Hub A", presetId: "e2-small", requestId: "worker-create-1",
  });
  const hubId = (await findLatestHub("workspace-worker-a"));
  await acceptSetHubDomain(ownerA, {workspaceId: "workspace-worker-a", hubId, hostname: "hub-worker-a.example.invalid", requestId: "worker-domain-1"});
  await db.doc(paths.workspaceHub("workspace-worker-a", hubId)).update({domainStatus: "verified"});
  const jobId = `create-${hubId}`;
  const beforeJob = await db.doc(paths.outbox(jobId)).get();
  await processOutboxJob(jobId);
  const afterJob = await db.doc(paths.outbox(jobId)).get();
  const hub = (await db.doc(paths.workspaceHub("workspace-worker-a", hubId)).get()).data();
  assert(hub.workflowState === "awaiting_owner_setup" && hub.domainStatus === "verified", `create worker must retain the resource and stop before protected owner setup: beforeJob=${JSON.stringify(beforeJob.data())} afterJob=${JSON.stringify(afterJob.data())} hub=${JSON.stringify(hub)}`);
  const start = await acceptStartStop(ownerA, {workspaceId: "workspace-worker-a", hubId, requestId: "worker-setup-start", action: "start"});
  await processOutboxJob(start.operationId);
  const setupHub = (await db.doc(paths.workspaceHub("workspace-worker-a", hubId)).get()).data();
  assert(setupHub.observedState === "running" && setupHub.workflowState === "awaiting_owner_setup", "setup start must expose a running Hub without silently completing owner setup");
  const {verifyHubSetup} = require("../../functions/lib/services/setup.js");
  await verifyHubSetup(ownerA, {workspaceId: "workspace-worker-a", hubId});
  const setupStop = await acceptStartStop(ownerA, {workspaceId: "workspace-worker-a", hubId, requestId: "worker-setup-stop", action: "stop", acknowledgeDisruption: true});
  await processOutboxJob(setupStop.operationId);
  await assertOperation("workspace-worker-a", hubId, setupStop.operationId, "succeeded");
  return hubId;
}

async function seedWorkspace(workspaceId, owner, provisionedHubs) {
  const batch = db.batch();
  batch.set(db.doc(paths.workspace(workspaceId)), {name: workspaceId, lifecycle: "active", schemaVersion: 1});
  batch.set(db.doc(paths.workspaceMember(workspaceId, owner.uid)), {workspaceId, role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.userMembership(owner.uid, workspaceId)), {workspaceId, role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.policy(workspaceId)), {maxHubs: 1, maxConcurrentRunningHubs: 1, allowedPresets: ["e2-small"]});
  batch.set(db.doc(paths.usage(workspaceId)), {provisionedHubs, reservedRunningHubs: 0});
  batch.set(db.doc(paths.platformUsage()), {provisionedHubs: provisionedHubs, reservedRunningHubs: 0});
  await batch.commit();
}

async function seedReadyHub(workspaceId, hubId, resource) {
  const batch = db.batch();
  batch.set(db.doc(paths.workspaceHub(workspaceId, hubId)), {
    workspaceId, name: "Worker Hub B", presetId: "e2-small", hostname: "hub-worker-b.example.invalid", canonicalUrl: resource.canonicalUrl,
    domainStatus: "verified", desiredState: "stopped", observedState: "stopped", readiness: "offline", workflowState: "ready", generation: 0, lastCheckedAt: new Date(),
    createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(paths.resource(hubId)), {...resource, provisioningStep: "stopped", createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  await batch.commit();
}

async function seedPaginationHubs() {
  const batch = db.batch();
  for (let index = 0; index < 105; index += 1) {
    batch.set(db.doc(paths.workspaceHub("workspace-worker-pagination", `page-fresh-${String(index).padStart(3, "0")}`)), {
      workspaceId: "workspace-worker-pagination", name: "Fresh pagination fixture", presetId: "e2-small", desiredState: "stopped",
      observedState: "stopped", readiness: "offline", workflowState: "ready", generation: 0, lastCheckedAt: new Date(),
      createdAt: new Date(), updatedAt: new Date(),
    });
  }
  batch.set(db.doc(paths.workspaceHub("workspace-worker-pagination", "zz-pagination-stale")), {
    workspaceId: "workspace-worker-pagination", name: "Stale pagination fixture", presetId: "e2-small", desiredState: "stopped",
    observedState: "stopped", readiness: "offline", workflowState: "ready", generation: 0, lastCheckedAt: new Date(0),
    createdAt: new Date(), updatedAt: new Date(),
  });
  await batch.commit();
}

async function findLatestHub(workspaceId) {
  const snapshot = await db.collection(`workspaces/${workspaceId}/hubs`).limit(1).get();
  if (snapshot.empty) throw new Error("expected a created Hub");
  return snapshot.docs[0].id;
}

async function assertOperation(workspaceId, hubId, operationId, expectedState) {
  const operation = await db.doc(paths.operation(workspaceId, hubId, operationId)).get();
  if (!operation.exists) throw new Error(`operation ${operationId} was not found`);
  assert(operation.data().state === expectedState, `expected operation ${operationId} to be ${expectedState}, received ${operation.data().state}`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
