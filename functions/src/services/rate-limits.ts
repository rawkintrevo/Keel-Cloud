import {createHash} from "node:crypto";
import {Timestamp} from "firebase-admin/firestore";
import {FieldValue, db} from "../firebase.js";
import {AppError} from "../domain/errors.js";
import {paths} from "../domain/paths.js";
import type {Transaction} from "firebase-admin/firestore";

export async function enforceRateLimit(
  transaction: Transaction,
  key: string,
  limit: number,
  windowMs: number,
  message: string,
): Promise<void> {
  const ref = db.doc(paths.rateLimit(hashKey(key)));
  const snapshot = await transaction.get(ref);
  const now = Date.now();
  const previous = snapshot.exists ? snapshot.data() as {windowStartMs?: number; count?: number} : {};
  const windowStartMs = typeof previous.windowStartMs === "number" && now - previous.windowStartMs < windowMs ? previous.windowStartMs : now;
  const count = windowStartMs === previous.windowStartMs ? (previous.count ?? 0) : 0;
  if (count >= limit) throw new AppError("rate-limited", message);
  transaction.set(ref, {
    windowStartMs,
    count: count + 1,
    windowStartAt: Timestamp.fromMillis(windowStartMs),
    updatedAt: FieldValue.serverTimestamp(),
  });
}

/**
 * Reserve a rate-limit slot in its own transaction before a command transaction
 * starts. Firestore requires every transaction read to happen before its first
 * write; keeping this reservation separate also counts rejected attempts.
 */
export async function enforceRateLimitKey(
  key: string,
  limit: number,
  windowMs: number,
  message: string,
): Promise<void> {
  await db.runTransaction((transaction) => enforceRateLimit(transaction, key, limit, windowMs, message));
}

function hashKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}
