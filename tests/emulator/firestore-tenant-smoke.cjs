const fs = require("node:fs");
const path = require("node:path");
const {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
} = require("@firebase/rules-unit-testing");

async function main() {
  const projectRoot = path.resolve(__dirname, "../..");
  const testEnv = await initializeTestEnvironment({
    projectId: "demo-keel-cloud",
    firestore: {
      host: "127.0.0.1",
      port: 8080,
      rules: fs.readFileSync(path.join(projectRoot, "firestore.rules"), "utf8"),
    },
  });

  try {
    await seed(testEnv);
    const owner = testEnv.authenticatedContext("owner-a", {
      email: "owner@example.com",
      email_verified: true,
    }).firestore();
    const viewer = testEnv.authenticatedContext("viewer-a", {
      email: "viewer@example.com",
      email_verified: true,
    }).firestore();
    const revoked = testEnv.authenticatedContext("revoked-a", {
      email: "revoked@example.com",
      email_verified: true,
    }).firestore();
    const otherTenant = testEnv.authenticatedContext("owner-b", {
      email: "other@example.com",
      email_verified: true,
    }).firestore();
    const anonymous = testEnv.unauthenticatedContext().firestore();

    await assertSucceeds(owner.doc("workspaces/workspace-a").get());
    await assertSucceeds(owner.doc("workspaces/workspace-a/members/owner-a").get());
    await assertSucceeds(owner.collection("workspaces/workspace-a/members").get());
    await assertSucceeds(owner.doc("workspaces/workspace-a/audit/audit-a").get());
    await assertSucceeds(viewer.doc("workspaces/workspace-a").get());
    await assertSucceeds(viewer.doc("workspaces/workspace-a/members/viewer-a").get());
    await assertSucceeds(viewer.doc("workspaces/workspace-a/hubs/hub-a").get());

    await assertFails(viewer.doc("workspaces/workspace-a/members/owner-a").get());
    await assertFails(viewer.collection("workspaces/workspace-a/members").get());
    await assertFails(viewer.doc("workspaces/workspace-a/audit/audit-a").get());
    await assertFails(viewer.doc("workspaces/workspace-b").get());
    await assertFails(viewer.doc("workspaces/workspace-b/hubs/hub-b").get());
    await assertFails(otherTenant.doc("workspaces/workspace-a").get());
    await assertFails(owner.doc("workspaces/workspace-b").get());
    await assertFails(owner.doc("workspaces/workspace-a/hubs/hub-a").set({name: "client write"}));
    await assertFails(owner.doc("workspaces/workspace-a/members/owner-a").set({role: "viewer"}));
    await assertFails(anonymous.doc("workspaces/workspace-a").get());
    await assertFails(revoked.doc("workspaces/workspace-a").get());

    console.log("Firestore tenant smoke passed: scoped reads, cross-tenant denial, viewer limits, revoked access and client-write denial verified.");
  } finally {
    await testEnv.cleanup();
  }
}

async function seed(testEnv) {
  await testEnv.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const records = [
      ["workspaces/workspace-a", {name: "Workspace A", lifecycle: "active", schemaVersion: 1}],
      ["workspaces/workspace-a/members/owner-a", {workspaceId: "workspace-a", role: "owner", status: "active"}],
      ["workspaces/workspace-a/members/viewer-a", {workspaceId: "workspace-a", role: "viewer", status: "active"}],
      ["workspaces/workspace-a/members/revoked-a", {workspaceId: "workspace-a", role: "viewer", status: "revoked"}],
      ["workspaces/workspace-a/hubs/hub-a", {workspaceId: "workspace-a", name: "Hub A"}],
      ["workspaces/workspace-a/audit/audit-a", {actorUid: "owner-a", action: "start", outcome: "accepted", correlationId: "audit-a"}],
      ["workspaces/workspace-b", {name: "Workspace B", lifecycle: "active", schemaVersion: 1}],
      ["workspaces/workspace-b/members/owner-b", {workspaceId: "workspace-b", role: "owner", status: "active"}],
      ["workspaces/workspace-b/hubs/hub-b", {workspaceId: "workspace-b", name: "Hub B"}],
      ["users/owner-a/memberships/workspace-a", {workspaceId: "workspace-a", role: "owner", status: "active"}],
      ["users/viewer-a/memberships/workspace-a", {workspaceId: "workspace-a", role: "viewer", status: "active"}],
      ["users/revoked-a/memberships/workspace-a", {workspaceId: "workspace-a", role: "viewer", status: "revoked"}],
      ["users/owner-b/memberships/workspace-b", {workspaceId: "workspace-b", role: "owner", status: "active"}],
    ];
    const batch = db.batch();
    for (const [documentPath, value] of records) batch.set(db.doc(documentPath), value);
    await batch.commit();
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
