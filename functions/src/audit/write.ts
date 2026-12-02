import {randomUUID} from "node:crypto";
import {FieldValue, db} from "../firebase.js";
import {paths} from "../domain/paths.js";
import type {Transaction} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";

export function auditInTransaction(
  transaction: Transaction,
  workspaceId: string,
  input: {
    actorUid: string;
    action: string;
    resourceId?: string;
    outcome: "accepted" | "rejected" | "succeeded" | "failed";
    correlationId: string;
  },
): void {
  logger.info("Keel audit event", {
    event: "keel.audit",
    workspaceId,
    actorUid: input.actorUid,
    action: input.action,
    outcome: input.outcome,
    correlationId: input.correlationId,
    ...(input.resourceId ? {resourceId: input.resourceId} : {}),
  });
  transaction.create(db.doc(paths.audit(workspaceId, randomUUID())), {
    ...input,
    createdAt: FieldValue.serverTimestamp(),
  });
}
