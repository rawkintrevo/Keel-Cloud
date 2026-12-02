const {db, FieldValue} = require("../../functions/lib/firebase.js");
const {acceptCreateMachine, acceptMachineStartStop} = require("../../functions/lib/services/machine-commands.js");
const {processMachineJob} = require("../../functions/lib/services/machine-worker.js");
const {getMockMachineProvider} = require("../../functions/lib/providers/index.js");
const {paths} = require("../../functions/lib/domain/paths.js");

const owner = {uid: "machine-smoke-owner", email: "machine-owner@example.com"};

async function main() {
  const workspaceId = "machine-smoke-workspace";
  const hubId = "machine-smoke-hub";
  await seed(workspaceId, hubId);

  const created = await acceptCreateMachine(owner, {workspaceId, hubId, name: "Smoke worker", presetId: "small", requestId: "machine-create-smoke"});
  const machineId = (await db.collection(`workspaces/${workspaceId}/hubs/${hubId}/machines`).limit(1).get()).docs[0].id;
  await processMachineJob(created.operationId);
  let machine = (await db.doc(paths.workspaceMachine(workspaceId, hubId, machineId)).get()).data();
  assert(machine.observedState === "stopped" && !machine.activeOperationId, "machine creation should finish stopped");

  const started = await acceptMachineStartStop(owner, {workspaceId, hubId, machineId, requestId: "machine-start-smoke", action: "start"});
  await processMachineJob(started.operationId);
  machine = (await db.doc(paths.workspaceMachine(workspaceId, hubId, machineId)).get()).data();
  assert(machine.observedState === "running" && machine.runningReservation === true, "machine start should reserve running capacity");

  const stopped = await acceptMachineStartStop(owner, {workspaceId, hubId, machineId, requestId: "machine-stop-smoke", action: "stop", acknowledgeDisruption: true});
  await processMachineJob(stopped.operationId);
  machine = (await db.doc(paths.workspaceMachine(workspaceId, hubId, machineId)).get()).data();
  const usage = (await db.doc(paths.machineUsage(workspaceId)).get()).data();
  assert(machine.observedState === "stopped" && usage.reservedRunningMachines === 0, "machine stop should release running capacity");

  const replay = await acceptCreateMachine(owner, {workspaceId, hubId, name: "Smoke worker", presetId: "small", requestId: "machine-create-smoke"});
  assert(replay.operationId === created.operationId, "machine creation should be idempotent");
  assert((await db.collection(`workspaces/${workspaceId}/hubs/${hubId}/machines`).get()).size === 1, "idempotent create should not duplicate the machine");
  console.log("Machine smoke passed: preset validation, create, start/stop reservations and idempotent replay verified.");
}

async function seed(workspaceId, hubId) {
  const batch = db.batch();
  batch.set(db.doc(paths.workspace(workspaceId)), {name: workspaceId, lifecycle: "active", schemaVersion: 1});
  batch.set(db.doc(paths.workspaceMember(workspaceId, owner.uid)), {workspaceId, role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.userMembership(owner.uid, workspaceId)), {workspaceId, role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.workspaceHub(workspaceId, hubId)), {workspaceId, name: "Smoke Hub", presetId: "e2-small", canonicalUrl: "https://hub.example.test", hostname: "hub.example.test", desiredState: "running", observedState: "running", readiness: "ready", workflowState: "ready", generation: 1, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
  batch.set(db.doc(paths.machinePolicy(workspaceId)), {maxMachines: 3, maxConcurrentRunningMachines: 2, allowedPresets: ["small", "medium", "large"]});
  batch.set(db.doc(paths.machineUsage(workspaceId)), {provisionedMachines: 0, reservedRunningMachines: 0});
  batch.set(db.doc(paths.platformMachineUsage()), {provisionedMachines: 0, reservedRunningMachines: 0});
  await batch.commit();
  getMockMachineProvider();
}

function assert(condition, message) { if (!condition) throw new Error(message); }

main().catch((error) => { console.error(error); process.exitCode = 1; });
