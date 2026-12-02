import {db} from "../firebase.js";
import type {WorkspacePolicyDocument} from "@keel-cloud/contracts";
import {defaultWorkspacePolicy, CONFIG} from "../config.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {getActiveMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {auditInTransaction} from "../audit/write.js";

export async function getWorkspacePolicy(principal: Principal, workspaceId: string): Promise<WorkspacePolicyDocument> {
  return db.runTransaction(async (transaction) => {
    const membership = await getActiveMembership(transaction, principal, workspaceId);
    requireRole(membership.role, ["owner", "admin", "operator", "viewer"]);
    const snapshot = await transaction.get(db.doc(paths.policy(workspaceId)));
    return snapshot.exists ? snapshot.data() as WorkspacePolicyDocument : defaultWorkspacePolicy;
  });
}

export async function updateWorkspacePolicy(
  principal: Principal,
  input: {workspaceId: string; maxHubs: number; maxConcurrentRunningHubs: number; allowedPresets: Array<"e2-small">},
): Promise<WorkspacePolicyDocument> {
  const nextPolicy: WorkspacePolicyDocument = {
    maxHubs: input.maxHubs,
    maxConcurrentRunningHubs: input.maxConcurrentRunningHubs,
    allowedPresets: input.allowedPresets,
  };
  if (nextPolicy.maxHubs > CONFIG.globalMaxHubs || nextPolicy.maxConcurrentRunningHubs > CONFIG.globalMaxRunningHubs || nextPolicy.maxConcurrentRunningHubs > nextPolicy.maxHubs) {
    throw new AppError("invalid-argument", "Workspace policy exceeds the platform limits.");
  }
  return db.runTransaction(async (transaction) => {
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, ["owner"]);
    const workspaceRef = db.doc(paths.workspace(input.workspaceId));
    const policyRef = db.doc(paths.policy(input.workspaceId));
    const usageRef = db.doc(paths.usage(input.workspaceId));
    const [workspaceSnapshot, usageSnapshot] = await Promise.all([
      transaction.get(workspaceRef), transaction.get(usageRef),
    ]);
    if (!workspaceSnapshot.exists || (workspaceSnapshot.data() as {lifecycle?: string}).lifecycle !== "active") throw new AppError("failed-precondition", "The workspace is not active.");
    const usage = usageSnapshot.exists ? usageSnapshot.data() as {provisionedHubs?: number; reservedRunningHubs?: number} : {};
    if ((usage.provisionedHubs ?? 0) > nextPolicy.maxHubs || (usage.reservedRunningHubs ?? 0) > nextPolicy.maxConcurrentRunningHubs) {
      throw new AppError("failed-precondition", "The policy cannot be lower than resources already provisioned or running.");
    }
    transaction.set(policyRef, nextPolicy, {merge: false});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "update_policy", outcome: "succeeded", correlationId: policyRef.id});
    return nextPolicy;
  });
}
