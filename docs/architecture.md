# Keel Cloud architecture

## Boundary

The management portal is a Firebase-hosted React app. Firebase Auth identifies the operator, Firestore exposes only safe workspace projections, and callable Cloud Functions are the only path to lifecycle mutation. The Hub is an unmodified upstream Keel service on a dedicated Compute Engine VM. Functions never proxy Hub WebSockets, host Keel data, or store Keel credentials.

```mermaid
flowchart LR
  B[Browser] --> H[Firebase Hosting]
  H --> A[Firebase Auth]
  H --> C[Callable Functions]
  H --> F[Safe Firestore views]
  C --> O[Firestore outbox]
  O --> W[Lifecycle worker]
  W --> G[Compute Engine API]
  G --> V[Dedicated Keel VM]
  B -->|new HTTPS tab| V
  B -->|Hub page: request worker| C
  C --> M[Managed worker VM]
  M -->|normal manual pairing| V
```

## Tenant model

The authoritative membership is `workspaces/{workspaceId}/members/{uid}` with `status == active`. `users/{uid}/memberships/{workspaceId}` is a discovery index only. Every Hub lives below its workspace; the server verifies the path, the Hub document's workspace ID, and the private `hubResources/{hubId}` owner labels before changing infrastructure.

Firestore rules are default-deny. Members can read their own safe profile/membership index, active workspace projections and Hub operations. Owner/admin audit reads and all writes are server-only. Admin SDK bypassing rules is intentional, which is why callable and worker authorization is repeated server-side.

## Lifecycle authority

Each lifecycle command runs in a Firestore transaction. It creates an operation and deterministic outbox intent together, increments a fencing generation, records desired state, and reserves running quota for start. The outbox worker revalidates generation, desired state, ownership and resource identity before every provider side effect. Provider acceptance is not readiness: a Hub is ready only after the pinned release health contract (`/health`, `service: pi-device-hub`, `status: ok`) succeeds over the server-owned HTTPS origin.

The scheduled reconciler retries missed/failed outbox work, observes external console changes and leaves unresolved state visible as an actionable error. It never auto-stops a running Hub, never recreates a missing VM, and never deletes a disk that may contain data. A stopped Hub keeps its disk, stable hostname and resource identity.

Managed worker machines have a separate Firestore projection, private provider resource, quota counters, outbox and lifecycle worker. A worker's infrastructure state is independent from Hub readiness. The portal does not receive pairing credentials or report Keel pairing state; the user completes normal Keel pairing through the worker's loopback UI over an administrator-granted IAP tunnel.

## Provisioning phases

1. Reserve workspace/global capacity and create the Hub projection.
2. Create an approved Compute Engine address, durable disk and VM with managed labels.
3. Configure upstream `keel-agent@0.128.0` with a fail-closed persistent data mount and supported Hub HTTPS service.
4. Enter `awaiting_owner_setup`; the owner creates the first Keel account through a protected setup window. The portal never receives that password.
5. Verify registration is closed and `/health` is the expected service before publishing ready.

The current code implements phases 1–3 interfaces and exposes the owner-setup state. Completing live phase 5 requires access to the configured VM and an operational registration-closed verification path; it is not represented as complete merely by clicking a browser acknowledgement.

## Deliberate non-goals

There is no public signup, automatic shutdown, idle timer, Cloud Run Hub, Firestore-backed Keel database, iframe, WebSocket relay, user-supplied shell/image/cloud project, or destructive delete API. Firebase membership is not Keel membership.
