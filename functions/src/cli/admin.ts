import {getApps, initializeApp} from "firebase-admin/app";
import {getAuth} from "firebase-admin/auth";
import {getFirestore, FieldValue} from "firebase-admin/firestore";
import {randomUUID} from "node:crypto";
import {isIP} from "node:net";
import {defaultWorkspacePolicy, CONFIG} from "../config.js";
import {paths} from "../domain/paths.js";
import {getComputeProvider} from "../providers/index.js";
import {verifyHubHealth} from "../providers/health.js";
import {hostnameSchema} from "@keel-cloud/contracts";
import type {HubDocument, OwnedHubResource, MembershipDocument, ProviderObservation, WorkspacePolicyDocument} from "@keel-cloud/contracts";
import {reconcileDueJobs} from "../services/worker.js";
import {computeHubResourceClaims, reserveResourceClaims} from "../services/resource-claims.js";

const adminProjectId = process.env.GCLOUD_PROJECT ?? process.env.GCP_PROJECT;
if (!adminProjectId) throw new Error("Set GCLOUD_PROJECT to the intended Firebase/GCP project before running the admin CLI.");
if (getApps().length === 0) initializeApp({projectId: adminProjectId});
const db = getFirestore();

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  const flags = parseFlags(args);
  if (command === "bootstrap") await bootstrap(flags);
  else if (command === "adopt") await adopt(flags);
  else if (command === "reconcile") {
    const processed = await reconcileDueJobs(Math.min(500, Math.max(1, Number(flags.limit ?? 100))));
    console.log(JSON.stringify({processed}, null, 2));
  } else {
    throw new Error("Usage: admin.js bootstrap|adopt [--flag value]");
  }
}

async function bootstrap(flags: Record<string, string>): Promise<void> {
  const identity = await resolveIdentity(flags);
  const uid = identity.uid;
  const workspaceId = flags.workspace ? validateOpaqueId(flags.workspace, "workspace") : randomUUID();
  const name = flags.name ?? "Keel workspace";
  const email = identity.email;
  const membership: MembershipDocument = {workspaceId, role: "owner", status: "active", ...(email ? {email} : {}), createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()};
  await db.runTransaction(async (transaction) => {
    const workspaceRef = db.doc(paths.workspace(workspaceId));
    const memberRef = db.doc(paths.workspaceMember(workspaceId, uid));
    const indexRef = db.doc(paths.userMembership(uid, workspaceId));
    const [workspaceSnapshot, memberSnapshot, indexSnapshot, policySnapshot, usageSnapshot, platformUsageSnapshot] = await Promise.all([
      transaction.get(workspaceRef),
      transaction.get(memberRef),
      transaction.get(indexRef),
      transaction.get(db.doc(paths.policy(workspaceId))),
      transaction.get(db.doc(paths.usage(workspaceId))),
      transaction.get(db.doc(paths.platformUsage())),
    ]);
    if (workspaceSnapshot.exists || memberSnapshot.exists || indexSnapshot.exists || policySnapshot.exists || usageSnapshot.exists) {
      throw new Error("Bootstrap target already exists; choose a new workspace ID or inspect the existing records.");
    }
    if (!platformUsageSnapshot.exists) {
      transaction.create(db.doc(paths.platformUsage()), {provisionedHubs: 0, reservedRunningHubs: 0, updatedAt: FieldValue.serverTimestamp()});
    }
    transaction.create(workspaceRef, {name, lifecycle: "active", schemaVersion: 1, createdAt: FieldValue.serverTimestamp()});
    transaction.create(memberRef, membership);
    transaction.create(indexRef, membership);
    transaction.create(db.doc(paths.policy(workspaceId)), defaultWorkspacePolicy);
    transaction.create(db.doc(paths.usage(workspaceId)), {provisionedHubs: 0, reservedRunningHubs: 0});
    transaction.set(db.doc(paths.platform("global")), {maxHubs: CONFIG.globalMaxHubs, maxConcurrentRunningHubs: CONFIG.globalMaxRunningHubs, provider: CONFIG.provider, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    if (email) transaction.set(db.doc(paths.user(uid)), {email, updatedAt: FieldValue.serverTimestamp()}, {merge: true});
  });
  console.log(JSON.stringify({workspaceId, ownerUid: uid, role: "owner"}, null, 2));
}

async function resolveIdentity(flags: Record<string, string>): Promise<{uid: string; email?: string}> {
  if (!flags.uid && !flags.email) throw new Error("Provide --email after the owner has signed in, or provide --uid.");
  const auth = getAuth();
  try {
    const user = flags.uid ? await auth.getUser(flags.uid) : await auth.getUserByEmail(flags.email?.trim().toLowerCase() ?? "");
    const email = user.email?.trim().toLowerCase();
    if (flags.email && email && email !== flags.email.trim().toLowerCase()) throw new Error("The supplied email does not match the Firebase Auth user.");
    return {uid: user.uid, ...(email ? {email} : {})};
  } catch (error) {
    if (error instanceof Error && error.message === "The supplied email does not match the Firebase Auth user.") throw error;
    throw new Error("The owner Google identity was not found in Firebase Auth. Sign in once at the deployed portal, then retry bootstrap with --email.");
  }
}

async function adopt(flags: Record<string, string>): Promise<void> {
  const workspaceId = validateOpaqueId(required(flags, "workspace"), "workspace");
  const hubId = flags.hub ? validateOpaqueId(flags.hub, "hub") : randomUUID();
  const name = flags.name ?? "Adopted Keel Hub";
  const projectId = validateProjectId(flags.project ?? CONFIG.projectId);
  const zone = validateDnsLabel(flags.zone ?? CONFIG.defaultZone, "zone");
  const region = validateDnsLabel(flags.region ?? zone.replace(/-[a-z]$/, ""), "region");
  const instanceName = validateDnsLabel(required(flags, "instance"), "instance");
  const canonicalUrl = required(flags, "url");
  const parsed = canonicalUrl.startsWith("mock://") ? null : new URL(canonicalUrl);
  if (parsed && (parsed.protocol !== "https:" || parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password)) throw new Error("--url must be an HTTPS origin without a path or credentials");
  const hostname = parsed?.hostname ?? `mock-${hubId}.example.invalid`;
  if (parsed && (!hostnameSchema.safeParse(hostname).success || isIP(hostname))) throw new Error("--url must use a public DNS hostname");
  if (flags.ip && (!isPublicIpv4(flags.ip) || isIP(flags.ip) !== 4)) throw new Error("--ip must be a public IPv4 address");
  const resource: OwnedHubResource = {
    hubId, workspaceId, provider: CONFIG.provider, projectId, zone, region, instanceName, canonicalUrl,
    ...(flags.ip ? {staticIp: flags.ip} : {}),
    labels: {"keel-cloud-managed": "true", "keel-cloud-workspace": workspaceId, "keel-cloud-hub": hubId},
  };
  let observation: ProviderObservation = {observedState: "stopped", rawStatus: "UNKNOWN", ready: false};
  let registrationClosed = false;
  if (CONFIG.provider === "compute-engine") {
    observation = await getComputeProvider().observe(resource);
    if (observation.observedState === "missing" || observation.observedState === "error") throw new Error("The Compute resource failed ownership verification.");
    resource.instanceNumericId = observation.instanceNumericId;
    if (observation.observedState === "running") {
      if (!resource.staticIp) throw new Error("Adopting a running Compute Hub requires --ip so HTTPS readiness can be verified.");
      const health = await verifyHubHealth(resource);
      if (!health.ready || health.registrationClosed !== true) throw new Error(`The adopted Hub failed HTTPS readiness or still permits registration: ${health.message}`);
      registrationClosed = true;
    }
  } else {
    registrationClosed = true;
  }
  const workflowState = observation.observedState === "running" && registrationClosed ? "ready" : "awaiting_owner_setup";
  const hub: HubDocument = {
    workspaceId, name, presetId: "e2-small", hostname, canonicalUrl, domainStatus: parsed ? "verified" : "not_configured",
    desiredState: observation.observedState === "running" ? "running" : "stopped", observedState: observation.observedState,
    readiness: observation.observedState === "running" && registrationClosed ? "ready" : observation.observedState === "running" ? "unhealthy" : "offline", workflowState, generation: 0,
    ...(registrationClosed ? {registrationClosed: true} : {}),
    ...(observation.observedState === "running" ? {runningReservation: true} : {}),
    createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp(),
  };
  await db.runTransaction(async (transaction) => {
    const [workspaceSnapshot, hubSnapshot, resourceSnapshot, usageSnapshot, platformUsageSnapshot, policySnapshot, claimSnapshot] = await Promise.all([
      transaction.get(db.doc(paths.workspace(workspaceId))),
      transaction.get(db.doc(paths.workspaceHub(workspaceId, hubId))),
      transaction.get(db.doc(paths.resource(hubId))),
      transaction.get(db.doc(paths.usage(workspaceId))),
      transaction.get(db.doc(paths.platformUsage())),
      transaction.get(db.doc(paths.policy(workspaceId))),
      transaction.get(db.doc(paths.domainClaim(hostname))),
    ]);
    if (!workspaceSnapshot.exists) throw new Error("Workspace does not exist; bootstrap it before adopting a Hub.");
    if ((workspaceSnapshot.data() as {lifecycle?: string}).lifecycle !== "active") throw new Error("Workspace is not active.");
    if (hubSnapshot.exists || resourceSnapshot.exists) throw new Error("The Hub or resource identity already exists.");
    if (claimSnapshot.exists) throw new Error("That domain is already claimed by another Hub.");
    const usage = usageSnapshot.exists ? usageSnapshot.data() as {provisionedHubs?: number; reservedRunningHubs?: number} : {};
    const platformUsage = platformUsageSnapshot.exists ? platformUsageSnapshot.data() as {provisionedHubs?: number; reservedRunningHubs?: number} : {};
    const policy = policySnapshot.exists ? policySnapshot.data() as WorkspacePolicyDocument : defaultWorkspacePolicy;
    if ((usage.provisionedHubs ?? 0) >= policy.maxHubs || (platformUsage.provisionedHubs ?? 0) >= CONFIG.globalMaxHubs) throw new Error("Hub quota is full.");
    if (observation.observedState === "running" && ((usage.reservedRunningHubs ?? 0) >= policy.maxConcurrentRunningHubs || (platformUsage.reservedRunningHubs ?? 0) >= CONFIG.globalMaxRunningHubs)) throw new Error("Running Hub quota is full.");
    if (CONFIG.provider === "compute-engine") {
      await reserveResourceClaims(transaction, computeHubResourceClaims(projectId, zone, region, hubId), workspaceId, hubId);
    }
    transaction.create(db.doc(paths.workspaceHub(workspaceId, hubId)), hub);
    transaction.create(db.doc(paths.resource(hubId)), {...resource, createdAt: FieldValue.serverTimestamp(), updatedAt: FieldValue.serverTimestamp()});
    transaction.create(db.doc(paths.domainClaim(hostname)), {hostname, workspaceId, hubId, trustedAdoption: true, createdAt: FieldValue.serverTimestamp()});
    transaction.set(db.doc(paths.usage(workspaceId)), {provisionedHubs: (usage.provisionedHubs ?? 0) + 1, reservedRunningHubs: (usage.reservedRunningHubs ?? 0) + (observation.observedState === "running" ? 1 : 0), updatedAt: FieldValue.serverTimestamp()}, {merge: true});
    transaction.set(db.doc(paths.platformUsage()), {provisionedHubs: (platformUsage.provisionedHubs ?? 0) + 1, reservedRunningHubs: (platformUsage.reservedRunningHubs ?? 0) + (observation.observedState === "running" ? 1 : 0), updatedAt: FieldValue.serverTimestamp()}, {merge: true});
  });
  console.log(JSON.stringify({workspaceId, hubId, instanceName, canonicalUrl}, null, 2));
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for --${key}`);
    flags[key] = value;
    index += 1;
  }
  return flags;
}

function required(flags: Record<string, string>, key: string): string {
  const value = flags[key];
  if (!value) throw new Error(`Missing --${key}`);
  return value;
}

function validateOpaqueId(value: string, label: string): string {
  if (!/^[a-zA-Z0-9_-]{3,80}$/.test(value)) throw new Error(`--${label} must contain only letters, numbers, hyphens or underscores.`);
  return value;
}

function validateDnsLabel(value: string, label: string): string {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/.test(value) || value.length > 253) {
    throw new Error(`--${label} must be a valid DNS name.`);
  }
  return value;
}

function validateProjectId(value: string): string {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(value)) throw new Error("--project must be a valid Google Cloud project ID.");
  return value;
}

function isPublicIpv4(value: string): boolean {
  if (isIP(value) !== 4) return false;
  const [a, b] = value.split(".").map(Number);
  return a !== 0 && a !== 10 && a !== 127 && !(a === 100 && b >= 64 && b <= 127) && !(a === 169 && b === 254) && !(a === 172 && b >= 16 && b <= 31) && !(a === 192 && b === 168) && a < 224;
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "Admin command failed");
  process.exitCode = 1;
});
