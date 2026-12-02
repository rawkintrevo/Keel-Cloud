import {randomBytes, randomUUID, createHash} from "node:crypto";
import {isIP} from "node:net";
import {promises as dns} from "node:dns";
import type {HubDocument, JobOutboxDocument, OperationDocument, OwnedHubResource} from "@keel-cloud/contracts";
import {hostnameSchema} from "@keel-cloud/contracts";
import {FieldValue, db} from "../firebase.js";
import {paths} from "../domain/paths.js";
import {AppError} from "../domain/errors.js";
import {getActiveMembership, requireRole} from "../auth/membership.js";
import type {Principal} from "../auth/principal.js";
import {auditInTransaction} from "../audit/write.js";

type DomainCommandResponse = {
  accepted: true;
  operationId: string;
  correlationId: string;
  hostname: string;
  txtRecord: string;
  txtValue: string;
};

export async function acceptSetHubDomain(
  principal: Principal,
  input: {workspaceId: string; hubId: string; hostname: string; requestId: string},
): Promise<DomainCommandResponse> {
  const parsed = hostnameSchema.safeParse(input.hostname);
  if (!parsed.success || isIP(parsed.data)) throw new AppError("invalid-argument", "Enter a public DNS hostname, not an IP address.");
  const hostname = parsed.data;
  const correlationId = randomUUID();
  const receiptId = hashReceipt(principal.uid, input.workspaceId, input.hubId, input.requestId);
  const receiptRef = db.doc(paths.receipt(receiptId));
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const claimRef = db.doc(paths.domainClaim(hostname));
  const jobRef = db.doc(paths.outbox(`create-${input.hubId}`));
  const token = randomBytes(24).toString("base64url");
  const txtRecord = `_keel-cloud.${hostname}`;
  const txtValue = `keel-cloud-verification=${token}`;

  return db.runTransaction(async (transaction) => {
    const [receiptSnapshot, hubSnapshot, claimSnapshot] = await Promise.all([
      transaction.get(receiptRef), transaction.get(hubRef), transaction.get(claimRef),
    ]);
    if (receiptSnapshot.exists) {
      const receipt = receiptSnapshot.data() as DomainCommandResponse;
      if (receipt.hostname !== hostname) throw new AppError("idempotency-conflict", "This request ID was already used for a different hostname.");
      return receipt;
    }
    if (!hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
    const membership = await getActiveMembership(transaction, principal, input.workspaceId);
    requireRole(membership.role, ["owner", "admin"]);
    const hub = hubSnapshot.data() as HubDocument;
    const previousClaimRef = hub.hostname && hub.hostname !== hostname ? db.doc(paths.domainClaim(hub.hostname)) : undefined;
    const previousClaimSnapshot = previousClaimRef ? await transaction.get(previousClaimRef) : undefined;
    if (hub.workspaceId !== input.workspaceId) throw new AppError("permission-denied", "Hub ownership could not be verified.");
    if (!["dns_setup_pending", "provisioning"].includes(hub.workflowState)) {
      throw new AppError("failed-precondition", "A Hub domain can only be assigned before protected owner setup is complete.");
    }
    if (hub.hostname && hub.hostname !== hostname && hub.domainStatus === "verified") {
      throw new AppError("failed-precondition", "A verified Hub domain cannot be changed.");
    }
    if (previousClaimSnapshot?.exists) {
      const previousClaim = previousClaimSnapshot.data() as {workspaceId?: string; hubId?: string};
      if (previousClaim.workspaceId !== input.workspaceId || previousClaim.hubId !== input.hubId) {
        throw new AppError("failed-precondition", "The existing Hub domain claim could not be released safely.");
      }
    }
    if (claimSnapshot.exists) {
      const claim = claimSnapshot.data() as {workspaceId?: string; hubId?: string};
      if (claim.workspaceId !== input.workspaceId || claim.hubId !== input.hubId) throw new AppError("already-exists", "That domain is already claimed by another Hub.");
    }
    const jobSnapshot = await transaction.get(jobRef);
    const existingJob = jobSnapshot.exists ? jobSnapshot.data() as JobOutboxDocument : undefined;
    const operationId = hub.activeOperationId ?? existingJob?.operationId;
    if (!operationId) throw new AppError("failed-precondition", "The Hub creation operation is no longer available for domain setup.");
    const operationSnapshot = await transaction.get(db.doc(paths.operation(input.workspaceId, input.hubId, operationId)));
    if (!operationSnapshot.exists || (operationSnapshot.data() as OperationDocument).command !== "create") {
      throw new AppError("failed-precondition", "The Hub creation operation is no longer available for domain setup.");
    }
    const response: DomainCommandResponse = {accepted: true, operationId, correlationId, hostname, txtRecord, txtValue};
    transaction.set(claimRef, {
      hostname, workspaceId: input.workspaceId, hubId: input.hubId, tokenHash: hashToken(token),
      createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
    }, {merge: true});
    if (previousClaimRef && previousClaimSnapshot?.exists) transaction.delete(previousClaimRef);
    transaction.update(hubRef, {
      hostname, canonicalUrl: `https://${hostname}`, domainStatus: "verification_pending",
      domainVerificationRecord: txtRecord, domainVerificationToken: token,
      dnsInstructions: dnsInstructions(hostname, txtRecord, txtValue), workflowState: "provisioning", updatedAt: FieldValue.serverTimestamp(),
    });
    if (!jobSnapshot.exists) {
      const job: JobOutboxDocument = {
        workspaceId: input.workspaceId, hubId: input.hubId, operationId, command: "create", generation: hub.generation,
        state: "pending", attempts: 0, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
      };
      transaction.create(jobRef, job);
    }
    transaction.create(receiptRef, {...response, payloadHash: hashPayload(input), actorUid: principal.uid, createdAt: FieldValue.serverTimestamp()});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "set_domain", resourceId: input.hubId, outcome: "accepted", correlationId});
    return response;
  });
}

export async function verifyHubDomain(
  principal: Principal,
  input: {workspaceId: string; hubId: string},
): Promise<{verified: true; hostname: string; staticIp?: string}> {
  const hubRef = db.doc(paths.workspaceHub(input.workspaceId, input.hubId));
  const memberSnapshot = await db.doc(paths.workspaceMember(input.workspaceId, principal.uid)).get();
  if (!memberSnapshot.exists || (memberSnapshot.data() as {status?: string}).status !== "active") throw new AppError("permission-denied", "You are not a member of this workspace.");
  requireRole((memberSnapshot.data() as {role: "owner" | "admin" | "operator" | "viewer"}).role, ["owner", "admin"]);
  const hubSnapshot = await hubRef.get();
  if (!hubSnapshot.exists) throw new AppError("not-found", "The requested Hub does not exist in this workspace.");
  const hub = hubSnapshot.data() as HubDocument;
  if (!hub.hostname || !hub.domainVerificationRecord || !hub.domainVerificationToken) throw new AppError("failed-precondition", "Assign a Hub domain before verifying DNS.");

  const txtValues = await resolveTxt(hub.domainVerificationRecord);
  const expectedTxt = `keel-cloud-verification=${hub.domainVerificationToken}`;
  if (!txtValues.includes(expectedTxt)) throw new AppError("failed-precondition", `The TXT record ${hub.domainVerificationRecord} was not found yet.`);
  const resourceSnapshot = await db.doc(paths.resource(input.hubId)).get();
  const resource = resourceSnapshot.exists ? resourceSnapshot.data() as OwnedHubResource : undefined;
  const staticIp = resource?.staticIp;
  if (staticIp) {
    const addresses = await resolve4(hub.hostname);
    if (!addresses.includes(staticIp)) throw new AppError("failed-precondition", `The A record for ${hub.hostname} does not point to the assigned Hub IP yet.`);
  }

  await db.runTransaction(async (transaction) => {
    const currentSnapshot = await transaction.get(hubRef);
    if (!currentSnapshot.exists) throw new AppError("not-found", "The requested Hub no longer exists.");
    const current = currentSnapshot.data() as HubDocument;
    if (current.domainVerificationToken !== hub.domainVerificationToken) throw new AppError("failed-precondition", "The domain claim changed while verification was running.");
    const nextWorkflowState = ["dns_setup_pending", "provisioning"].includes(current.workflowState) && resource ? "awaiting_owner_setup" : current.workflowState;
    transaction.update(hubRef, {
      domainStatus: "verified",
      domainVerifiedAt: FieldValue.serverTimestamp(),
      workflowState: nextWorkflowState,
      ...(nextWorkflowState === "awaiting_owner_setup" && resource ? {ownerSetupInstructions: ownerSetupInstructions(resource)} : {}),
      updatedAt: FieldValue.serverTimestamp(),
    });
    if (resource) transaction.set(db.doc(paths.resource(input.hubId)), {canonicalUrl: current.canonicalUrl, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    auditInTransaction(transaction, input.workspaceId, {actorUid: principal.uid, action: "verify_domain", resourceId: input.hubId, outcome: "succeeded", correlationId: randomUUID()});
  });
  return {verified: true, hostname: hub.hostname, ...(staticIp ? {staticIp} : {})};
}

function ownerSetupInstructions(resource: OwnedHubResource): string {
  const tunnel = `gcloud compute ssh ${resource.instanceName} --project=${resource.projectId} --zone=${resource.zone} --tunnel-through-iap -- -N -L 18790:127.0.0.1:8790`;
  const closeRegistration = `gcloud compute ssh ${resource.instanceName} --project=${resource.projectId} --zone=${resource.zone} --tunnel-through-iap --command='sudo -u keel env HOME=/var/lib/keel-hub keel hub restart --allow-registration=false'`;
  return [
    "Protected setup is ready. The Hub is intentionally reachable only through an IAP tunnel until the first Keel owner is created and registration is closed.",
    "1. An owner or admin clicks Start Hub here.",
    `2. From a workstation with gcloud access, run: ${tunnel}`,
    "3. Keep that command running and open http://127.0.0.1:18790 in the same workstation. Create the first Keel owner account.",
    `4. In a second terminal, close registration with: ${closeRegistration}`,
    "5. Return here and choose Verify owner setup. Do not expose TCP port 8790 or enable public registration.",
  ].join("\n");
}

async function resolveTxt(record: string): Promise<string[]> {
  try {
    const values = await dns.resolveTxt(record);
    return values.map((parts) => parts.join(""));
  } catch {
    throw new AppError("failed-precondition", `The TXT record ${record} could not be resolved yet.`);
  }
}

async function resolve4(hostname: string): Promise<string[]> {
  try {
    return await dns.resolve4(hostname);
  } catch {
    throw new AppError("failed-precondition", `The A record for ${hostname} could not be resolved yet.`);
  }
}

function dnsInstructions(hostname: string, txtRecord: string, txtValue: string): string {
  const mapacheLabel = hostname.endsWith(".mapache.tools") ? hostname.slice(0, -".mapache.tools".length) : undefined;
  const providerHint = mapacheLabel ? ` For Squarespace's mapache.tools DNS editor, enter TXT host/name "_keel-cloud.${mapacheLabel}" and A host/name "${mapacheLabel}"; do not enter "mapache.tools" again.` : "";
  return `Add TXT at the full DNS name ${txtRecord} with value ${txtValue}.${providerHint} After the Hub reserves its static IP, add an A record at ${hostname} pointing to that IP. Leave any unrelated portal CNAME unchanged. Return here and choose Verify DNS.`;
}

function hashReceipt(uid: string, workspaceId: string, hubId: string, requestId: string): string {
  return createHash("sha256").update(`${uid}:${workspaceId}:${hubId}:set-domain:${requestId}`).digest("hex");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function hashPayload(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
