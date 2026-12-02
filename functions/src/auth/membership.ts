import type {Role, MembershipDocument} from "@keel-cloud/contracts";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import type {Principal} from "./principal.js";
import type {Transaction, DocumentSnapshot} from "firebase-admin/firestore";
import {db} from "../firebase.js";

export async function getActiveMembership(
  transaction: Transaction,
  principal: Principal,
  workspaceId: string,
): Promise<MembershipDocument & {role: Role}> {
  const snapshot = await transaction.get(db.doc(paths.workspaceMember(workspaceId, principal.uid)));
  if (!snapshot.exists) throw new AppError("permission-denied", "You are not a member of this workspace.");
  const membership = snapshot.data() as MembershipDocument;
  if (membership.status !== "active") throw new AppError("permission-denied", "Your workspace membership is not active.");
  return membership as MembershipDocument & {role: Role};
}

export function requireRole(role: Role, allowed: readonly Role[]): void {
  if (!allowed.includes(role)) throw new AppError("permission-denied", "Your role cannot perform this action.");
}

export function readMembership(snapshot: DocumentSnapshot): MembershipDocument & {role: Role} {
  if (!snapshot.exists) throw new AppError("permission-denied", "You are not a member of this workspace.");
  return snapshot.data() as MembershipDocument & {role: Role};
}
