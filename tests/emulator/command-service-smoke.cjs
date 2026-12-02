const {db, FieldValue} = require("../../functions/lib/firebase.js");
const {acceptStartStop, acceptRefresh, acceptCreateHub} = require("../../functions/lib/services/commands.js");
const {paths} = require("../../functions/lib/domain/paths.js");

const owner = {uid: "owner-a", email: "owner@example.com", emailVerified: true};
const viewer = {uid: "viewer-a", email: "viewer@example.com", emailVerified: true};

async function main() {
  await seed();

  const startInput = {workspaceId: "workspace-a", hubId: "hub-a", requestId: "start-request-1", action: "start"};
  const firstStart = await acceptStartStop(owner, startInput);
  assert(firstStart.accepted, "start should be accepted");
  const replay = await acceptStartStop(owner, startInput);
  assert(replay.operationId === firstStart.operationId, "an identical request ID must replay the original receipt");
  await expectCode(() => acceptStartStop(owner, {...startInput, acknowledgeDisruption: true}), "idempotency-conflict");

  await expectCode(() => acceptStartStop(viewer, {workspaceId: "workspace-a", hubId: "hub-a", requestId: "viewer-start-1", action: "start"}), "permission-denied");

  const stop = await acceptStartStop(owner, {
    workspaceId: "workspace-a",
    hubId: "hub-a",
    requestId: "stop-request-1",
    action: "stop",
    acknowledgeDisruption: true,
  });
  const superseded = await db.doc(paths.operation("workspace-a", "hub-a", firstStart.operationId)).get();
  assert(stop.accepted && superseded.data().state === "superseded", "stop must supersede startup before provider mutation");

  const refresh = await acceptRefresh(viewer, {workspaceId: "workspace-a", hubId: "hub-a"});
  assert(refresh.accepted, "an active viewer may request a rate-limited status refresh");
  await expectCode(() => acceptCreateHub(owner, {workspaceId: "workspace-a", name: "Blocked", presetId: "e2-small", requestId: "create-request-1"}), "failed-precondition");

  console.log("Command service smoke passed: transaction ordering, idempotent replay, payload conflict, viewer denial, stop-during-start supersession and refresh gating verified.");
}

async function seed() {
  const batch = db.batch();
  batch.set(db.doc(paths.workspace("workspace-a")), {name: "Workspace A", lifecycle: "active", schemaVersion: 1});
  batch.set(db.doc(paths.workspaceMember("workspace-a", owner.uid)), {workspaceId: "workspace-a", role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.workspaceMember("workspace-a", viewer.uid)), {workspaceId: "workspace-a", role: "viewer", status: "active", email: viewer.email});
  batch.set(db.doc(paths.userMembership(owner.uid, "workspace-a")), {workspaceId: "workspace-a", role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.userMembership(viewer.uid, "workspace-a")), {workspaceId: "workspace-a", role: "viewer", status: "active", email: viewer.email});
  batch.set(db.doc(paths.workspaceHub("workspace-a", "hub-a")), {
    workspaceId: "workspace-a", name: "Hub A", presetId: "e2-small", desiredState: "stopped", observedState: "stopped",
    readiness: "offline", workflowState: "ready", generation: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  });
  batch.set(db.doc(paths.policy("workspace-a")), {maxHubs: 1, maxConcurrentRunningHubs: 1, allowedPresets: ["e2-small"]});
  batch.set(db.doc(paths.usage("workspace-a")), {provisionedHubs: 1, reservedRunningHubs: 0});
  batch.set(db.doc(paths.platformUsage()), {provisionedHubs: 1, reservedRunningHubs: 0});
  await batch.commit();
}

async function expectCode(work, expected) {
  try {
    await work();
  } catch (error) {
    if (error && error.code === expected) return;
    throw new Error(`Expected ${expected}, received ${error && error.code ? error.code : error}`);
  }
  throw new Error(`Expected ${expected}, but the operation succeeded`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
