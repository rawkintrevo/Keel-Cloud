import {createHash, randomBytes, randomUUID} from "node:crypto";
import type {MembershipDocument, Role} from "@keel-cloud/contracts";
import {FieldValue, db} from "../firebase.js";
import {CONFIG} from "../config.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {getActiveMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {auditInTransaction} from "../audit/write.js";
import {enforceRateLimitKey} from "./rate-limits.js";

export async function createInvitation(principal: Principal, input: {workspaceId: string; email: string; role: "admin" | "operator" | "viewer"}): Promise<{inviteId: string; inviteUrl: string; expiresAt: string}> {
  const token = randomBytes(32).toString("base64url");
  const inviteId = randomUUID();
  const expires = new Date(Date.now() + CONFIG.invitationTtlMs);
  await enforceRateLimitKey(`invite:${principal.uid}:${input.workspaceId}`, 10, 60 * 60 * 1000, "Invitation creation is temporarily rate-limited.");
  await db.runTransaction(async (transaction) => {
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, ["owner", "admin"]);
    if (membership.role === "admin" && input.role === "admin") throw new AppError("permission-denied", "Admins cannot invite another admin.");
    const workspaceSnapshot = await transaction.get(db.doc(paths.workspace(input.workspaceId)));
    if (!workspaceSnapshot.exists || (workspaceSnapshot.data() as {lifecycle?: string}).lifecycle !== "active") {
      throw new AppError("failed-precondition", "This workspace is not accepting invitations.");
    }
    transaction.create(db.doc(paths.invitation(inviteId)), {
      workspaceId: input.workspaceId, email: input.email.toLowerCase(), role: input.role, tokenHash: hashToken(token),
      status: "pending", invitedBy: principal.uid, expiresAt: expires, createdAt: FieldValue.serverTimestamp(),
    });
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "invite", resourceId: inviteId, outcome: "accepted", correlationId: inviteId});
  });
  return {inviteId, inviteUrl: `${process.env.PUBLIC_APP_ORIGIN ?? "http://localhost:5173"}/?invite=${encodeURIComponent(token)}`, expiresAt: expires.toISOString()};
}

export async function acceptInvitation(principal: Principal, token: string): Promise<{workspaceId: string}> {
  if (!principal.email || !principal.emailVerified) throw new AppError("email-verification-required", "Verify your Google account email before accepting an invitation.");
  await enforceRateLimitKey(`accept-invite:${principal.uid}`, 10, 60 * 60 * 1000, "Invitation acceptance is temporarily rate-limited.");
  const tokenHash = hashToken(token);
  const snapshot = await db.collection("invitations").where("tokenHash", "==", tokenHash).where("status", "==", "pending").limit(1).get();
  if (snapshot.empty) throw new AppError("invite-invalid", "This invitation is invalid, expired, or already used.");
  const inviteRef = snapshot.docs[0].ref;
  return db.runTransaction(async (transaction) => {
    const inviteSnapshot = await transaction.get(inviteRef);
    if (!inviteSnapshot.exists) throw new AppError("invite-invalid", "This invitation is no longer available.");
    const invite = inviteSnapshot.data() as {workspaceId: string; email: string; role: Role; expiresAt?: {toMillis?: () => number}; status: string; invitedBy: string};
    if (invite.status !== "pending" || invite.email !== principal.email || (invite.expiresAt?.toMillis?.() ?? 0) < Date.now()) {
      throw new AppError("invite-invalid", "This invitation is invalid for the signed-in identity or has expired.");
    }
    const workspaceRef = db.doc(paths.workspace(invite.workspaceId));
    const memberRef = db.doc(paths.workspaceMember(invite.workspaceId, principal.uid));
    const indexRef = db.doc(paths.userMembership(principal.uid, invite.workspaceId));
    const workspaceSnapshot = await transaction.get(workspaceRef);
    if (!workspaceSnapshot.exists) throw new AppError("not-found", "The invitation workspace no longer exists.");
    const workspace = workspaceSnapshot.data() as {lifecycle?: string};
    if (workspace.lifecycle !== "active") throw new AppError("failed-precondition", "This workspace is not accepting membership changes.");
    const inviterSnapshot = await transaction.get(db.doc(paths.workspaceMember(invite.workspaceId, invite.invitedBy)));
    if (!inviterSnapshot.exists || (inviterSnapshot.data() as MembershipDocument).status !== "active") {
      throw new AppError("invite-invalid", "The invitation issuer no longer has authority in this workspace.");
    }
    const inviter = inviterSnapshot.data() as MembershipDocument;
    if (inviter.role === "admin" && invite.role === "admin") throw new AppError("invite-invalid", "This administrator invitation is no longer valid.");
    const existingSnapshot = await transaction.get(memberRef);
    if (existingSnapshot.exists && (existingSnapshot.data() as MembershipDocument).status === "active") {
      throw new AppError("already-member", "This Google identity already has active workspace access.");
    }
    const membership: MembershipDocument = {
      workspaceId: invite.workspaceId, role: invite.role, status: "active", email: principal.email,
      ...(principal.displayName ? {displayName: principal.displayName} : {}),
      invitedBy: invite.invitedBy, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    };
    transaction.set(memberRef, membership);
    transaction.set(indexRef, membership);
    transaction.update(inviteRef, {status: "consumed", consumedBy: principal.uid, consumedAt: FieldValue.serverTimestamp()});
    transaction.set(db.doc(paths.user(principal.uid)), {
      email: principal.email,
      ...(principal.displayName ? {displayName: principal.displayName} : {}),
      updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    auditInTransaction(transaction, invite.workspaceId, {actorUid: principal.uid, action: "accept_invite", resourceId: inviteRef.id, outcome: "succeeded", correlationId: inviteRef.id});
    return {workspaceId: invite.workspaceId};
  });
}

export async function cancelInvitation(principal: Principal, input: {workspaceId: string; inviteId: string}): Promise<{cancelled: true}> {
  await enforceRateLimitKey(`cancel-invite:${principal.uid}:${input.workspaceId}`, 30, 60 * 60 * 1000, "Invitation cancellation is temporarily rate-limited.");
  await db.runTransaction(async (transaction) => {
    const actor = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(actor.role, ["owner", "admin"]);
    const inviteRef = db.doc(paths.invitation(input.inviteId));
    const inviteSnapshot = await transaction.get(inviteRef);
    if (!inviteSnapshot.exists) throw new AppError("not-found", "That invitation does not exist.");
    const invite = inviteSnapshot.data() as {workspaceId?: string; status?: string};
    if (invite.workspaceId !== input.workspaceId) throw new AppError("permission-denied", "That invitation does not belong to this workspace.");
    if (invite.status !== "pending") throw new AppError("failed-precondition", "Only pending invitations can be cancelled.");
    transaction.update(inviteRef, {status: "cancelled", cancelledBy: principal.uid, cancelledAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "cancel_invite", resourceId: input.inviteId, outcome: "accepted", correlationId: input.inviteId});
  });
  return {cancelled: true};
}

export async function revokeMember(principal: Principal, input: {workspaceId: string; uid: string}): Promise<{revoked: true}> {
  if (principal.uid === input.uid) throw new AppError("invalid-argument", "Use a separate owner transfer flow before removing yourself.");
  await enforceRateLimitKey(`revoke-member:${principal.uid}:${input.workspaceId}`, 30, 60 * 60 * 1000, "Member changes are temporarily rate-limited.");
  await db.runTransaction(async (transaction) => {
    const actor = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(actor.role, ["owner", "admin"]);
    const targetRef = db.doc(paths.workspaceMember(input.workspaceId, input.uid));
    const indexRef = db.doc(paths.userMembership(input.uid, input.workspaceId));
    const targetSnapshot = await transaction.get(targetRef);
    if (!targetSnapshot.exists) throw new AppError("not-found", "That member does not exist.");
    const target = targetSnapshot.data() as MembershipDocument;
    if (actor.role === "admin" && target.role === "owner") throw new AppError("permission-denied", "Admins cannot revoke an owner.");
    if (actor.role === "admin" && target.role === "admin") throw new AppError("permission-denied", "Admins cannot revoke another administrator.");
    if (target.role === "owner") {
      const ownerQuery = db.collection(`workspaces/${input.workspaceId}/members`).where("role", "==", "owner").where("status", "==", "active");
      const ownerSnapshot = await transaction.get(ownerQuery);
      if (ownerSnapshot.size <= 1) throw new AppError("last-owner", "The last owner cannot be removed.");
    }
    transaction.update(targetRef, {status: "revoked", updatedAt: FieldValue.serverTimestamp(), revokedBy: principal.uid});
    transaction.update(indexRef, {status: "revoked", updatedAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "revoke_member", resourceId: input.uid, outcome: "accepted", correlationId: randomUUID()});
  });
  return {revoked: true};
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
