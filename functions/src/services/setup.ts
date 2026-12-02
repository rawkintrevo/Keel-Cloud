import {randomUUID} from "node:crypto";
import type {HubDocument, OwnedHubResource} from "@keel-cloud/contracts";
import {FieldValue, db} from "../firebase.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {readMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {getComputeProvider} from "../providers/index.js";
import {verifyHubHealth} from "../providers/health.js";
import {auditInTransaction} from "../audit/write.js";

export async function verifyHubSetup(
  principal: Principal,
  input: {workspaceId: string; hubId: string},
): Promise<{verified: true; hostname: string; message: string}> {
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const memberSnapshot = await db.doc(paths.workspaceMember(input.workspaceId, principal.uid)).get();
  const membership = readMembership(memberSnapshot);
  if (membership.status !== "active") throw new AppError("permission-denied", "Your workspace membership is not active.");
  requireRole(membership.role, ["owner", "admin"]);

  const [hubSnapshot, resourceSnapshot] = await Promise.all([hubRef.get(), db.doc(paths.resource(input.hubId)).get()]);
  if (!hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
  if (!resourceSnapshot.exists) throw new AppError("failed-precondition", "The Hub has not finished provisioning yet.");
  const hub = hubSnapshot.data() as HubDocument;
  const resource = resourceSnapshot.data() as OwnedHubResource;
  if (hub.workspaceId !== input.workspaceId || resource.workspaceId !== input.workspaceId || resource.hubId !== input.hubId) {
    throw new AppError("permission-denied", "Hub ownership could not be verified.");
  }
  if (hub.domainStatus !== "verified" || !hub.hostname) throw new AppError("failed-precondition", "Verify the Hub domain before completing protected setup.");

  const provider = getComputeProvider();
  const observation = await provider.observe(resource);
  if (observation.observedState === "missing" || observation.observedState === "error") {
    throw new AppError("resource-ownership", observation.healthMessage ?? "The managed Hub resource could not be verified.");
  }
  if (observation.observedState !== "running" || !observation.ready) {
    throw new AppError("failed-precondition", "Start the Hub and wait for the managed VM to be running before verifying protected setup.");
  }
  if (resource.instanceNumericId && observation.instanceNumericId !== resource.instanceNumericId) {
    throw new AppError("resource-ownership", "The provider instance identity does not match the recorded Hub resource.");
  }

  const health = await verifyHubHealth(resource);
  if (!health.ready) throw new AppError("failed-precondition", health.message);
  if (health.registrationClosed !== true) {
    throw new AppError("failed-precondition", "Close Keel registration through the protected setup tunnel, then verify again.");
  }

  const correlationId = randomUUID();
  await db.runTransaction(async (transaction) => {
    const currentSnapshot = await transaction.get(hubRef);
    if (!currentSnapshot.exists) throw new AppError("not-found", "The requested Hub no longer exists.");
    const current = currentSnapshot.data() as HubDocument;
    if (current.workspaceId !== input.workspaceId || current.hostname !== hub.hostname || current.domainStatus !== "verified") {
      throw new AppError("failed-precondition", "The Hub domain changed while protected setup was being verified.");
    }
    transaction.update(hubRef, {
      workflowState: "ready",
      observedState: "running",
      readiness: "ready",
      registrationClosed: true,
      lastCheckedAt: FieldValue.serverTimestamp(),
      observationAgeSeconds: 0,
      ownerSetupInstructions: FieldValue.delete(),
      lastSafeError: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "verify_owner_setup", resourceId: input.hubId, outcome: "succeeded", correlationId});
  });
  return {verified: true, hostname: hub.hostname, message: "Protected Keel owner setup, closed registration and HTTPS health verified."};
}
