const {
  db,
  FieldValue,
} = require("../../functions/lib/firebase.js");
const {createInvitation, acceptInvitation, cancelInvitation} = require("../../functions/lib/services/invitations.js");
const {paths} = require("../../functions/lib/domain/paths.js");

const owner = {uid: "owner-a", email: "owner@example.com", emailVerified: true, displayName: "Owner"};
const admin = {uid: "admin-a", email: "admin@example.com", emailVerified: true, displayName: "Admin"};

async function main() {
  await seed();

  const first = await createInvitation(owner, {workspaceId: "workspace-a", email: "viewer@example.com", role: "viewer"});
  const firstToken = new URL(first.inviteUrl).searchParams.get("invite");
  if (!firstToken) throw new Error("createInvitation did not return a tokenized URL");

  const recipient = {uid: "viewer-a", email: "viewer@example.com", emailVerified: true};
  const accepted = await acceptInvitation(recipient, firstToken);
  assert(accepted.workspaceId === "workspace-a", "the invite should grant the intended workspace");
  const acceptedMember = await db.doc(paths.workspaceMember("workspace-a", "viewer-a")).get();
  assert(acceptedMember.exists && acceptedMember.data().role === "viewer", "the accepted member should have the invited role");
  assert(!Object.prototype.hasOwnProperty.call(acceptedMember.data(), "displayName"), "undefined display names must not be written");
  await expectCode(() => acceptInvitation(recipient, firstToken), "invite-invalid");

  const mismatch = await createInvitation(owner, {workspaceId: "workspace-a", email: "bound@example.com", role: "viewer"});
  const mismatchToken = new URL(mismatch.inviteUrl).searchParams.get("invite");
  await expectCode(() => acceptInvitation({...recipient, uid: "wrong-a", email: "wrong@example.com"}, mismatchToken), "invite-invalid");
  assert((await db.doc(paths.invitation(mismatch.inviteId)).get()).data().status === "pending", "email mismatch must not consume an invite");

  const expired = await createInvitation(owner, {workspaceId: "workspace-a", email: "expired@example.com", role: "viewer"});
  await db.doc(paths.invitation(expired.inviteId)).update({expiresAt: new Date(Date.now() - 1_000)});
  const expiredToken = new URL(expired.inviteUrl).searchParams.get("invite");
  await expectCode(() => acceptInvitation({uid: "expired-a", email: "expired@example.com", emailVerified: true}, expiredToken), "invite-invalid");
  assert((await db.doc(paths.invitation(expired.inviteId)).get()).data().status === "pending", "expired invites must remain unconsumed for auditability");

  const cancelled = await createInvitation(owner, {workspaceId: "workspace-a", email: "cancelled@example.com", role: "viewer"});
  await cancelInvitation(owner, {workspaceId: "workspace-a", inviteId: cancelled.inviteId});
  const cancelledToken = new URL(cancelled.inviteUrl).searchParams.get("invite");
  await expectCode(() => acceptInvitation({uid: "cancelled-a", email: "cancelled@example.com", emailVerified: true}, cancelledToken), "invite-invalid");

  const parallel = await createInvitation(owner, {workspaceId: "workspace-a", email: "parallel@example.com", role: "viewer"});
  const parallelToken = new URL(parallel.inviteUrl).searchParams.get("invite");
  const results = await Promise.allSettled([
    acceptInvitation({uid: "parallel-a", email: "parallel@example.com", emailVerified: true}, parallelToken),
    acceptInvitation({uid: "parallel-b", email: "parallel@example.com", emailVerified: true}, parallelToken),
  ]);
  assert(results.filter((result) => result.status === "fulfilled").length === 1, "parallel acceptance must have exactly one winner");
  assert(results.filter((result) => result.status === "rejected").length === 1, "parallel acceptance must reject the loser");

  const adminInvite = await createInvitation(admin, {workspaceId: "workspace-a", email: "admin-target@example.com", role: "viewer"});
  const adminInviteToken = new URL(adminInvite.inviteUrl).searchParams.get("invite");
  await expectCode(() => createInvitation(admin, {workspaceId: "workspace-a", email: "peer-admin@example.com", role: "admin"}), "permission-denied");
  assert(adminInviteToken, "admin invitation should still support permitted roles");

  console.log("Invitation service smoke passed: single-use, parallel winner, email binding, expiry, cancellation, role checks and undefined display-name handling verified.");
}

async function seed() {
  const batch = db.batch();
  batch.set(db.doc(paths.workspace("workspace-a")), {name: "Workspace A", lifecycle: "active", schemaVersion: 1});
  batch.set(db.doc(paths.workspaceMember("workspace-a", owner.uid)), {workspaceId: "workspace-a", role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.workspaceMember("workspace-a", admin.uid)), {workspaceId: "workspace-a", role: "admin", status: "active", email: admin.email});
  batch.set(db.doc(paths.userMembership(owner.uid, "workspace-a")), {workspaceId: "workspace-a", role: "owner", status: "active", email: owner.email});
  batch.set(db.doc(paths.userMembership(admin.uid, "workspace-a")), {workspaceId: "workspace-a", role: "admin", status: "active", email: admin.email});
  batch.set(db.doc(paths.platformUsage()), {provisionedHubs: 0, reservedRunningHubs: 0});
  batch.set(db.doc(paths.user(owner.uid)), {email: owner.email, updatedAt: FieldValue.serverTimestamp()});
  batch.set(db.doc(paths.user(admin.uid)), {email: admin.email, updatedAt: FieldValue.serverTimestamp()});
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
