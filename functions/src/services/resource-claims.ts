import {createHash} from "node:crypto";
import {FieldValue, db} from "../firebase.js";
import {AppError} from "../domain/errors.js";
import {paths} from "../domain/paths.js";

export type ResourceClaimKind = "instance" | "disk" | "address";

export interface ResourceClaimInput {
  kind: ResourceClaimKind;
  projectId: string;
  scope: string;
  name: string;
}

export function computeHubResourceClaims(projectId: string, zone: string, region: string, hubId: string): ResourceClaimInput[] {
  return [
    {kind: "instance", projectId, scope: zone, name: `keel-${hubId}`},
    {kind: "disk", projectId, scope: zone, name: `keel-disk-${hubId}`},
    {kind: "address", projectId, scope: region, name: `keel-ip-${hubId}`},
  ];
}

export async function reserveResourceClaims(
  transaction: FirebaseFirestore.Transaction,
  claims: ResourceClaimInput[],
  workspaceId: string,
  hubId: string,
): Promise<void> {
  const references = claims.map((claim) => ({claim, ref: db.doc(paths.resourceClaim(resourceClaimId(claim)))}));
  const snapshots = await Promise.all(references.map(({ref}) => transaction.get(ref)));
  for (let index = 0; index < references.length; index += 1) {
    const {claim, ref} = references[index];
    const snapshot = snapshots[index];
    if (snapshot.exists) {
      const existing = snapshot.data() as {workspaceId?: string; hubId?: string};
      if (existing.workspaceId !== workspaceId || existing.hubId !== hubId) {
        throw new AppError("resource-ownership", `The ${claim.kind} identity is already claimed by another Hub.`);
      }
      continue;
    }
    transaction.create(ref, {
      kind: claim.kind,
      projectId: claim.projectId,
      scope: claim.scope,
      name: claim.name,
      workspaceId,
      hubId,
      createdAt: FieldValue.serverTimestamp(),
    });
  }
}

function resourceClaimId(claim: ResourceClaimInput): string {
  return createHash("sha256").update(`${claim.kind}:${claim.projectId}:${claim.scope}:${claim.name}`).digest("hex");
}
