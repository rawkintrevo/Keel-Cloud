# Keel Cloud — implementation specification for Codex

**Status:** Implementation brief, not an existing implementation.  
**Product:** Invite-only, multi-tenant-ready management portal for on-demand Keel Hubs.  
**Delivery scope:** Complete M0–M4: automated provisioning, invitations, membership UI, isolated workspaces, backup/restore, and operational tooling. One owner/workspace/Hub is the first integration slice, not the delivery endpoint. Explicit non-goals and follow-on features remain outside this delivery.  
**Upstream:** https://github.com/xing-shuyin/keel/tree/main

## 0. Instructions to the coding agent

Implement this project in the current repository, inspecting existing files before making changes. If the repository is empty, scaffold the project described below. If it is not empty, preserve unrelated work and adapt the proposed layout to its conventions. Treat this document as the product specification, not as evidence that any proposed interface already exists. Verify current upstream Keel CLI commands, release versions, health endpoint, deployment behavior, and cloud SDK signatures against their source/docs before coding integrations. Record the exact upstream version tested. Use unmodified upstream Keel; resolve documented compatibility blockers through a verified compatible release or operational adaptation. An upstream fork is outside this delivery.

Proceed in vertical slices, starting with an emulator/mock-backed dashboard, then attach one real pre-provisioned VM, then implement automated provisioning. Implement the authorization and tenant model before exposing any cloud mutation. Write tests alongside each slice. Keep a `README.md`, `.env.example`, `docs/architecture.md`, `docs/operations.md`, and `docs/security.md`; document architectural decisions and outstanding risks. Maintain a checklist of acceptance criteria and show which have actually been tested. Do not claim cloud integration success if credentials or a test project are unavailable.

The implementation agent is authorized to deploy, create required billable resources, configure DNS and IAM, and run live integration tests within the configured project and managed resource scope without additional operator approval. Complete all milestones when credentials and configuration are available. Produce reproducible commands and inspect a dry-run/plan where supported, then execute without an approval checkpoint. Cleanup of newly created, unused resources is part of provisioning; preserve user data and unrelated resources. Public signup and destructive Hub/workspace deletion remain outside this delivery. Ask for missing configuration or access only when it cannot be established from the environment; routine implementation choices require no permission request. Do not invent working credentials, domains, APIs, health probes, or configuration flags. No service-account key JSON in the repository. Never commit secrets.

## 1. Product goals and non-goals

A user signs in to an always-available Firebase-hosted web portal. They can start an existing Keel Hub VM on demand, see provisioning/boot/readiness status, open the unmodified Keel Hub configuration UI in a new browser tab, and stop the VM when finished. A started Hub stays on until explicitly turned off. Session deadlines, maximum runtime, idle timeouts, and other automatic shutdown rules are follow-on work. The primary user workflow is remote access to the owner's machines through Keel's native device-access UI. Preserve upstream pairing, account management, WebSocket connections, and persistence. Cross-machine agent dispatch and multi-agent collaboration are not release acceptance requirements; preserve any supported upstream functionality without implementing missing upstream features. Stopping a Hub does not delete its disk or change its stable hostname.

The initial operator is the product owner, but this is not a singleton app: ownership, invitations, roles, quotas, resource identities, auditing, and data access must be workspace-scoped from the start. Support multiple independent workspace records and multiple users without assuming the currently signed-in user is the only owner in the system. A workspace may contain multiple members; each Hub belongs to a workspace rather than directly to a UID. Initially enforce one Hub per workspace through policy, not schema or hard-coded IDs. Users may eventually belong to several workspaces.

**Non-goals for MVP:** rewriting Keel's Hub; replacing its local database with Firestore; a new collaboration/agent UI; proxying remote desktops or WebSocket streams through Firebase Functions; running local coding engines in cloud functions; public self-service registration; subscription payments; automatic multi-region failover; true shared login with Keel; arbitrary user-configurable VM images, scripts, shell commands or cloud projects. Do not market Firebase membership as equivalent to Keel membership.

## 2. Architecture and critical decisions

```mermaid
flowchart TD
    U[Browser: management portal] --> H[Firebase Hosting / React]
    H --> A[Firebase Auth]
    H --> F[Callable Cloud Functions]
    H --> R[Firestore read-only workspace views]
    F --> R
    F --> Q[Cloud Tasks / reconciliation worker]
    Q --> G[Compute Engine API]
    Q --> R
    S[Scheduled reconciler] --> R
    S --> Q
    G --> V[Dedicated Keel Hub VM per workspace Hub]
    V --> D[Persistent disk + stable DNS / HTTPS]
    U -->|New browser tab; direct HTTPS| V
    C[Existing Keel devices] <-->|Existing Keel protocol / WSS| V
```

Use Firebase Hosting, Firebase Auth (Google sign-in initially), Firestore, second-generation Firebase Functions, Cloud Tasks or Firebase task queue functions, and a scheduled reconciliation function. Use Compute Engine Linux VMs as the initial compute provider. Use the official pinned `keel-agent` release and Keel's supported independent Hub deployment, with a persistent data directory and native service startup. Avoid Docker unless upstream deployment verification shows a clear operational benefit; native deployment minimizes compatibility issues. Use a static external IPv4 address and a stable DNS hostname initially. Expose HTTPS only, plus HTTP port 80 if needed for ACME challenge and HTTPS redirect. Never expose raw Hub port 8790 to the public internet.

A stopped VM avoids VM compute charges, but persistent disks, snapshots and reserved IP addresses may still incur charges. Firebase, network egress, DNS and logging may also cost money. A stopped VM may fail to restart due to zonal capacity. Cloud Run is not the initial provider because Keel uses persistent local data and long-lived connections; automatic scale-to-zero is not an adequate substitute for explicit lifecycle control. Define a narrow provider interface so other providers can be added later without promising portability of Keel's data.

Keel upstream stores Hub data using a persistent index, append logs and WAL. Never mount the same live data directory on multiple Hub instances, replace it at boot, or migrate it to Firestore. The management portal stores infrastructure metadata only. Cloud Functions never host the original Hub, relay traffic, or hold long-lived execution state.

## 3. Suggested repository layout

```text
keel-cloud/
  apps/web/                      # React + Vite + TypeScript
    src/
      auth/
      workspaces/
      hubs/
      components/
      lib/firebase.ts
  functions/                     # Node.js supported runtime + TypeScript
    src/
      index.ts
      auth/                      # principal, membership, invitations
      domain/                    # lifecycle, types, transition rules
      repositories/              # Firestore repositories
      providers/compute-engine.ts
      providers/mock.ts
      services/                  # commands, provisioning, reconciliation
      workers/                   # task queue handlers + scheduled reconciler
      audit/
  packages/contracts/            # shared validation schemas / DTOs
  infra/
    terraform/                   # project prerequisites, IAM, DNS, initial VM
    scripts/                     # idempotent guest setup, shutdown, backup
  tests/                         # unit, emulator, E2E, opt-in live smoke tests
  firestore.rules
  firestore.indexes.json
  firebase.json
  .firebaserc.example
  .env.example
  README.md
  docs/
```

Use strict TypeScript, a single lockfile, a supported Firebase Functions Node runtime, and reproducible package versions. Verify deployment packaging for local workspace dependencies: the deployed functions source must include compiled shared contracts or properly bundled dependencies. Use Vitest, Firebase Emulator Suite, and Playwright (or equivalent). Prefer Zod or another explicit runtime schema validator for every callable payload. Never rely on TypeScript types for validation at network boundaries. Keep infrastructure separate from application runtime; Terraform provisions shared prerequisites and the initial adoptable VM, not resources subsequently owned by the app's provisioning workflow. Avoid dual ownership of the same cloud resource by Terraform and application code.

## 4. Data model and tenant boundaries

Use opaque IDs and server-side timestamps. Below is a proposed Firestore schema; adapt field names consistently if implementation requires it. Store public/read-safe projections separately from privileged provider metadata.

| Path | Contents | Client access |
|---|---|---|
| `users/{uid}` | profile, display preferences | Own safe profile only |
| `users/{uid}/memberships/{workspaceId}` | workspace ID, role, membership status | Own read only; server maintained index |
| `workspaces/{workspaceId}` | name, createdAt, lifecycle, schemaVersion | Active members read |
| `workspaces/{workspaceId}/members/{uid}` | role, status, invitedBy, timestamps | Own membership or authorized admin reads |
| `workspaces/{workspaceId}/hubs/{hubId}` | name, safe hostname, desired/observed state, readiness, timestamps, startedAt, last safe error | Active members read |
| `workspaces/{workspaceId}/hubs/{hubId}/operations/{operationId}` | command, state, requestId, safe error, timestamps | Active members read |
| `workspaces/{workspaceId}/audit/{eventId}` | actor UID, action, resource ID, outcome, correlation ID | Owner/admin read |
| `hubResources/{hubId}` | authoritative workspace ID, project, zone, instance name and numeric ID, disk IDs, IP reservation, DNS record, provider op IDs, fencing generation | Server only |
| `workspacePolicies/{workspaceId}` | max hubs, max concurrent running hubs, allowed presets | Server only |
| `workspaceUsage/{workspaceId}` | transactional quota reservations / counters | Server only |
| `invitations/{inviteId}` | hashed one-time token if used, recipient binding, workspace, role, expiry, consumed status | Server only |
| `platformConfig/*` | signup policy, global quotas, allowed cloud projects/regions/presets | Server only |
| `commandReceipts/{receiptId}` | scoped idempotency key, payload hash, operation reference | Server only |
| `jobOutbox/{jobId}` | durable dispatch intent, generation, retry state | Server only |

Authoritative access is the current active workspace membership document, not an old token claim or membership index. The membership index supports workspace discovery only. Use server-side transactions when updating membership and its index. For queries, select a workspace and query within its path; do not fetch global Hub collections and filter in the browser. Keep secrets, raw cloud errors, internal operation details and sensitive Keel logs out of client-readable documents. Do not store Keel passwords, pairing credentials, model API keys, or full transcripts in Firebase.

Role matrix:

| Action | Owner | Admin | Operator | Viewer |
|---|---|---|---|---|
| Read Hub status/open link | yes | yes | yes | yes |
| Start/stop | yes | yes | yes | no |
| Create Hub / edit policy within platform limits | yes | yes | no | no |
| Invite/remove members | yes | yes, below own role | no | no |
| Transfer ownership / delete workspace | yes | no | no | no |
| Delete Hub permanently | yes | no | no | no |

Never allow removal or demotion of the last owner. Platform administrators who configure provisioning policy or alter global quotas are a separate privilege from workspace owners. Initially the operator creates the first owner/workspace through an explicit admin CLI using ADC; no automatic first-user-is-admin race. For this delivery, create every workspace and its first owner through the platform admin CLI; no workspace-creation UI or self-service workspace creation is required. Workspace owners/admins can then invite members and provision their Hub through the portal under policy. This is the simplest initial onboarding path; it requires no per-Hub platform approval. Google sign-in may create an Auth identity, but without a valid invitation or bootstrapped membership it must have no access to tenant data or compute actions. A UI message should explain that access is invite-only. Invitations must bind to a verified identity/email, expire, be single-use and be accepted transactionally. Early slices can use an operator-created allowlist or invite record; complete invitation acceptance by M4; do not hard-code a personal email in app logic.

Firestore rules must default-deny; authenticated users may read only authorized safe projections. All infrastructure, membership, audit, policy and operation writes are server-only. Do not use a blanket `allow read, write: if request.auth != null`. Admin SDK bypasses rules, so callable and worker authorization is mandatory. Test cross-tenant get/list and guessed IDs. Never trust a project, instance name, IP, service account, URL or role supplied by the client.

## 5. API and provider contracts

Prefer Firebase callable functions for browser commands; workers are private authenticated task handlers. Each command validates input, checks authentication and current membership/role, verifies resource ownership, enforces policy and quota, commits a durable operation and outbox intent, and returns quickly. Use App Check for production browser callables where supported; it supplements, not replaces, authorization. Workers revalidate resource ownership, generation, policy, and operation authority before effects; user commands that have not yet executed must be cancelled if the initiating membership is revoked. Internal cleanup and reconciliation jobs have explicitly scoped system authority.

Suggested APIs:

```ts
// Illustrative contract; implement validated runtime schemas.
type HubRef = { workspaceId: string; hubId: string };
type CommandRef = HubRef & { requestId: string };

createHub({ workspaceId, name, presetId, requestId })
startHub({ ...CommandRef })
stopHub({ ...CommandRef, acknowledgeDisruption })
refreshHubStatus({ ...HubRef })
// restricted provisioning/admin operations:
adoptHub({ workspaceId, approvedResourceAlias, requestId })
deleteHub({ ...CommandRef, confirmation }) // later, not enabled in initial MVP
```

`createHub`, `startHub`, `stopHub` return `{ operationId, accepted: true }`, not a promise that infrastructure is ready. The UI reads the safe Hub and operation docs via listeners. `refreshHubStatus` requests a rate-limited refresh, not an unrestricted Compute API call per browser poll. `adoptHub` is initially a privileged CLI or admin-only operation, using preconfigured trusted resource metadata and verifying exclusive ownership. Do not allow arbitrary VM adoption from a normal browser user.

```ts
interface ComputeProvider {
  provision(spec: ApprovedHubSpec, requestId: string): Promise<ProviderOperation>;
  start(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation>;
  stop(resource: OwnedHubResource, requestId: string): Promise<ProviderOperation>;
  observe(resource: OwnedHubResource): Promise<ProviderObservation>;
  getOperation(ref: ProviderOperationRef): Promise<ProviderOperationStatus>;
  // deletion only implemented/enabled after dedicated safety tests
}
```

Use official `@google-cloud/compute` clients or documented stable REST endpoints; inspect supported request ID fields and use stable UUIDs where available. Observe zonal operations and instance state separately. Persist returned provider operation identifiers. Do not wait for VM startup within a callable request. Use bounded worker steps and retry/reconciliation, with a mock provider supporting latency, failures, duplicated events and manual external state changes.

## 6. Lifecycle, concurrency and failure recovery

Separate desired state, actual VM state, Hub application readiness and operation state.

- Desired: `running` / `stopped` (plus explicit provisioning/deletion workflow metadata).
- Observed VM: `unknown`, `provisioning`, `staging`, `running`, `stopping`, `stopped`, `missing`, `error`; map actual provider statuses such as `TERMINATED` deliberately. Preserve raw status privately.
- Hub readiness: `unknown`, `booting`, `ready`, `unhealthy`, `offline`. VM `RUNNING` alone does not mean the Hub works.
- Operations: `accepted`, `dispatching`, `submitted`, `checking`, `succeeded`, `failed`, `superseded`, `needs_attention`.

Normal flow: stopped → start accepted → VM booting → HTTPS/Hub health verified → ready → stop accepted → VM terminating → stopped. UI must show observed state, pending action and observation age; Open Hub is enabled only after recent verified readiness (and disabled when stopping). Errors have actionable safe messages and a correlation ID. Do not mark an operation successful merely because the Compute API accepted it. A stopped state is not synonymous with deleted or missing.

Use a Firestore transaction to serialize lifecycle commands per Hub and reserve quota. Scope idempotency keys by workspace, Hub, actor and action; reject same key with different normalized payload. Persist a generation/fencing counter and one active lifecycle operation. Reject conflicting start requests while an operation is in flight (duplicate requests return the original receipt). Accept explicit Stop during startup or owner setup by recording stopped intent and superseding further startup work. If a provider start is already submitted, track it to a state where stop is legal and then submit stop; do not assume a Firestore generation can cancel an in-flight cloud request. Recovery must observe late provider results and converge to the latest explicit intent without creating another VM. Protect against multiple browser tabs, function concurrency, Cloud Tasks retries and races between user actions and reconciliation. Never use a process-local mutex as authority. Every external side effect must be recoverable if the worker crashes before recording its result: use deterministic resource IDs/labels and stable provider request IDs, then discover/observe before retrying. Check provider numeric instance identity and ownership labels before mutations; name reuse alone is insufficient.

Create the operation and outbox intent in the same transaction. A dispatcher enqueues deterministic jobs; duplicate dispatch is harmless. A scheduled reconciler repairs missed dispatch and stale worker leases, polls outstanding provider operations, detects manual console changes and reports resource drift. Use bounded batches and pagination, exponential backoff with jitter, and maximum retry/age budgets. Avoid unbounded recurring per-Hub polling for stopped Hubs; query due records and stale operations. A failed health check does not cause VM deletion or repeated restart loops. If state is uncertain, surface `needs_attention`, retain data and reservations until observed safe, and permit explicit authorized recovery. Do not automatically stop unrelated or unlabeled resources.

If a start operation succeeds but readiness fails, show `running / unhealthy`; allow a subsequent stop. If a stop fails, retain `running`/unknown state and alert the operator. If the provider reports a missing VM, mark missing and require explicit recovery rather than silently recreating an empty Hub. Verify stable hostname, HTTPS certificate and expected Keel health semantics; use a bounded request to the server-owned allowed hostname, reject redirects/unexpected hosts and prevent SSRF. Inspect upstream health endpoint and authentication requirements; if none is suitable, implement a minimal guest health probe or documented authenticated check without patching Keel. Never treat any HTTP 200 as proof of correct Hub readiness.

### Operational defaults

These are implementation defaults, not additional product decisions. Keep them in server-controlled configuration and document evidence-based changes without seeking routine approval.

| Concern | Default behavior |
|---|---|
| Reconciliation | Every minute; paginated batches of 100 due records. Observe running Hubs every minute and stopped Hubs every 15 minutes. |
| Readiness | HTTPS request timeout 5 seconds; ready observation expires after 2 minutes. A successful probe verifies the pinned release's expected response, not just HTTP status. |
| Operation bounds | 15 minutes for start/readiness or stop; 30 minutes for automated provisioning steps, excluding owner setup. On expiry surface failure/`needs_attention` and continue bounded observation of unresolved provider effects; do not auto-stop a running VM. |
| Worker recovery | Lease 2 minutes; at most 60 seconds of work per invocation. Retry transient failures with jitter from 5 seconds up to 5 minutes within the operation budget. |
| Console changes | When no command is active, reflect observed state and flag drift; do not automatically undo a console start/stop. Reconcile capacity counters, including externally started managed Hubs. An active explicit command continues toward its recorded intent. |
| Recovery controls | Provide status refresh and explicit stop in the portal, plus an admin CLI resume command for provisioning using existing step records. Unknown resource identity blocks mutation until repaired; never reset to an empty Hub. |
| Owner setup window | 30 minutes per protected registration window; preserve provisioning progress when the window closes. |
| Invitations | Verified-email binding, single-use acceptance, 7-day expiry; owner/admin copies an invite link for delivery. Automated invitation email is not required. |
| Initial capacity | One Hub per workspace; global maximum 2 provisioned and 2 running/reserved Hubs so the second-tenant acceptance test fits. Platform configuration can raise these limits. |
| Alerts | Cloud Monitoring policies for failed stops, unresolved operations, and resource drift; notification destination supplied in deployment configuration. |

Backups must not introduce an implicit shutdown policy. Provide an explicit maintenance backup command that explains any required interruption and restores the previous running state afterward; also support backups of already-stopped Hubs. Test restore before storing non-disposable owner data, and again for M4. Automated backup scheduling and retention policy may be selected during implementation, but must preserve this interruption rule.

## 7. VM setup and persistent Keel configuration

Initial development should adopt a manually provisioned dedicated VM, not build full provisioning before proving start/stop works. Use Debian/Ubuntu Linux supported by the pinned Keel release, Node.js version required by upstream (the inspected README states 22.19.0 or newer; verify at implementation), and a configurable low-cost general-purpose machine preset. Start with a modest preset such as e2-small and validate memory/CPU under real Hub traffic. Do not promise a free tier or fixed cost. The actual Hub does not execute coding workloads; those stay on connected devices.

Use a durable boot disk and/or separately mounted persistent data disk. Prefer an explicit data disk with deletion protection/auto-delete disabled and a dedicated `/var/lib/keel-hub` directory owned by a non-root Hub service user. Verify mounts before starting the service; fail closed rather than writing to the boot disk when the data disk is absent. Persist Keel's Hub config, account state, WAL/logs, service identity, and TLS renewal state as appropriate. Keep disk access restricted; avoid local SSD. Back up the data and certificate/config needed for restore; snapshot after stopping/quiescing the Hub for a consistent backup. Test restore to an isolated VM with no competing writer before promising disaster recovery. If bootstrap uses only the boot disk initially, document a migration path and ensure stop/start preserves it.

Verify `keel hub` / compatibility alias `pi-web-ui hub` commands and flags from the pinned release. Upstream documents an independent Hub service with a configurable `PI_DEVICE_HUB_DATA_DIR`, a default local port 8790, a public URL and registration settings. Prefer the supported service installer with its HTTPS configuration, or a documented external reverse proxy if required. Never install a second service that competes with Keel's own service manager. If native installation uses a systemd user service, configure appropriate lingering for unattended boot. Test a full reboot without SSH login. Public HTTPS must support WebSocket upgrades, request streaming and upstream origin isolation; do not buffer interactive streams. Restrict raw Hub port to loopback. Use an idempotent startup script or machine image: do not reinstall/update the package on every boot; do not reset credentials or overwrite data; detect mismatched existing installations; log nonsecret setup status. Pin the release and verify package provenance. No automatic upgrades in MVP.

**Initial Keel account bootstrap is a security gate.** The management portal login is not Keel login. Keep public registration disabled by default. Create the first Keel owner via a documented protected setup procedure (e.g. temporary operator-only firewall/VPN/SSH tunnel, with registration enabled solely within that protected window), then disable registration and verify from a public client before normal access. Do not expose a publicly reachable unclaimed registration-enabled Hub. Verify how the pinned release handles Origin, cookies and HTTPS when choosing a tunnel or restricted ingress. Do not store owner passwords in instance metadata, Firestore, startup scripts or logs. Keel's separate device and interaction credentials must remain under Keel's control.

Owner-assisted setup is an expected step, not a provisioning failure. Persist `awaiting_owner_setup` as provisioning workflow state, release worker leases while waiting, and show the owner concrete setup/resume instructions. The owner creates their Keel account directly through the protected upstream UI; the portal never receives their password. Reuse the same VM and disk on resume. Completion requires server-side verification that public registration is disabled and the Hub is healthy; a browser acknowledgement alone is insufficient. Keep normal public access closed until completion. A setup-window timeout closes temporary registration/access and allows reopening the protected setup flow; it does not stop or delete the VM. An explicit Stop remains available during this stage. M0 must verify a reproducible protected setup procedure against the pinned release, including owner access, closing registration, and unattended resumption.

Use a stable subdomain such as `hub-<opaque-id>.example.com`, generated server-side, with a static IP. Configure DNS and certificates before marking ready. Initial DNS setup may be manual; automated provisioning later may use a dedicated delegated Cloud DNS zone and separate restricted DNS identity. Do not allow a user to submit an arbitrary host or URL. Ensure certificate renewal works after extended shutdown: if a certificate expires while stopped, renew before exposing normal service and show a boot/renewal state. Test the actual chosen ACME strategy; do not disable TLS verification. IAP/OS Login for operator SSH where possible; no internet-wide SSH; only required ingress. Enable OS security updates under a documented policy. Use a dedicated VPC/firewall design; prevent unrestricted lateral access between tenant VMs (including via default network rules). Hub VM must not have management-plane service account permissions or access to other tenants' resources. Prefer no attached service account unless guest functionality genuinely needs one, then use narrowly scoped identity with no cross-tenant access.

## 8. On-until-stopped operation and shutdown semantics

Start takes no duration. A Hub stays running until an authorized user explicitly stops it; closing the portal, signing out, elapsed time, inactivity, or disconnected devices must not trigger shutdown. Store `requestedAt`, `startedAt`, and operation identity using server timestamps. Do not implement session deadlines, extension APIs, countdowns, provider-native maximum runtime, or scheduled/idle shutdown jobs in this delivery. Automatic shutdown rules, including idle timeouts, are follow-on work. Reconciliation schedules repair control-plane work and observe infrastructure; they are not shutdown timers. Operation retry/health-check timeouts may end an operation with a safe error but must not implicitly power off the VM.

Configure global and workspace caps for running/reserved Hubs to limit concurrent resource usage. These caps do not bound the cumulative cost of an indefinitely running Hub. Budget alerts are notifications, not hard spending caps. The UI must clearly say compute continues running and accruing charges until stopped.

Manual stop shows a warning that connected devices and active collaboration may be interrupted; require acknowledgement as part of the product interaction, with no additional deployment/operator approval step. Configure orderly service shutdown and verify actual Hub stop/flush behavior. Guest shutdown is best effort and time-limited; do not claim a graceful distributed task drain without an upstream-supported verified mechanism. Stopping the Hub does not necessarily stop agents running on remote devices. Never assume local work has ceased just because the VM is off. Future activity rules must use verified signals; unknown activity must not be labeled idle.

## 9. Web UI

Build a clean, responsive dashboard; use Keel's native UI for all collaboration and device settings. Do not embed it in an iframe or attempt to proxy through Firebase Hosting. On Open Hub, use a validated canonical HTTPS URL with a normal new-tab link (`target="_blank" rel="noopener noreferrer"`). Do not put Firebase tokens in URLs. Keel authentication remains separate; users may need to sign in again. Do not imply a Firebase workspace invitation grants a Keel account. Revoking Firebase membership blocks portal control but does not automatically revoke separate Keel accounts/device credentials: document the dual revocation procedure, and do not claim seamless SSO.

Screens:
- Login: Google sign-in, access-pending/no-membership message, sign out.
- Workspace selector: initially one workspace; support multiple without redesign.
- Workspace dashboard: list of Hubs, name, region/preset, status, last checked, started at, current operation, stable address, copy URL, open Keel, start/stop, refresh, safe error panel, cost caveat. Disable controls according to role and in-flight state; authorization is always server-enforced.
- Workspace members: owner/admin member list and invite/revoke controls, with invitation acceptance completed by M4. CLI instructions are an intermediate fallback, not a substitute for the delivered UI.
- Settings: workspace policy within platform limits, operational status, audit trail. No unrestricted machine configuration or destructive actions in MVP.

Design loading, empty, stopped, provisioning, starting, running-but-booting, ready, stopping, unhealthy, missing, permission-denied and stale/offline UI states. Do not show fictional device counts; omit until a verified Keel API can provide them. Provide keyboard navigation, accessible labels, responsive layouts, and explicit confirmation for disruptive actions. Use real Firestore subscriptions when deployed and mock provider in emulator mode; label mock data clearly. No public marketing site or elaborate design system required.

## 10. IAM, security, cost control and observability

Use separate deployment/provisioning and runtime identities. The initial lifecycle function/worker identity should have only required Firestore/task/Compute get/start/stop and operation-read permissions, ideally scoped to the dedicated VM resources where supported. A separate restricted provisioning worker may require broader permissions to create disks, instances and addresses; isolate it in a dedicated project/network for managed Hubs and restrict what can be created through server-controlled presets. Verify actual IAM permission lists with current APIs and document why each is needed. Do not grant Owner/Editor to runtime identities or expose Compute credentials to the browser. Use ADC and platform-managed credentials, not static keys. Secure task endpoints with IAM and expected queue identity; reject unauthenticated direct invocation. Configure secrets using Secret Manager only where necessary. Enable Firebase App Check, restricted CORS/origins if using HTTP endpoints, and rate limits for commands and invitations. Avoid exposing raw errors or stack traces. Use least privilege for guest, DNS, build/deploy and backup identities. Protect logs from secrets, task transcripts and credentials.

All user-facing commands enforce membership, scoped role, resource identity, quotas and input limits. Enforce an allowlist of regions, approved images, machine types, disk sizes, network and DNS suffix. No user-supplied cloud config, shell text, image URL, service account, DNS target or instance metadata. Rate-limit repeated refresh/start/stop requests and invitation attempts. Set global and per-workspace limits even during single-user rollout; reserve quota transactionally for in-flight provisioning and start operations. Do not release running capacity until provider observation confirms stopped/missing with appropriate reconciliation. Disable destructive APIs in MVP. Later deletion must be explicit, audited, require typed confirmation and have a distinct disk-retention/backup policy; never conflate stop with delete.

Write structured logs with workspaceId, hubId, operationId and correlationId (no secrets). Maintain append-only audit records of accepted/rejected lifecycle commands, state transitions, system reconciliation actions, and provider outcomes. Add retention policies, alerting for stale operations, failed shutdown, and resource drift. Document billing project, budget alerts, quota limits, disk/IP costs while stopped, and emergency `gcloud` stop commands. Use current regional pricing rather than hard-coded cost promises. No automatic deletion to save money. For multi-tenant expansion, measure disk/IP baseline cost per provisioned Hub and set explicit provisioning limits before increasing enrollment.

## 11. Provisioning strategy for expansion

Phase 1: one manually created VM, adopted into an ordinary workspace record using a privileged admin CLI. No special singleton code; all lifecycle APIs operate on workspace/hub IDs.

Phase 2: add `createHub` for owner/admin under server-enforced policy and quotas, without a manual approval queue. Use a server-generated resource identifier, labels, idempotent step records and a durable saga: reserve quota → reserve IP → create/configure disk → create VM → provision DNS/TLS → await protected owner account setup → verify registration closed and readiness → leave running until explicitly stopped. Record every created resource. If failure occurs, mark `needs_attention`, allow safe resume, and document explicit compensation for resources known to be new and unused. Never automatically delete a disk that may contain user data. Do not return ready until initial account registration is secured. Use per-Hub data, credentials, network identity and hostname. Prevent two concurrent operations or tenants from attaching the same disk or adopting the same VM. Ensure names and labels are collision-resistant; use a transactional resource-identity reservation to prevent duplicate ownership.

Phase 3: invite users and create independent workspaces under operator-set quotas. Verify a second tenant using a second isolated VM, including negative authorization and network tests. Add membership management UI and invite acceptance, backup/restore, resource drift reporting and controlled upgrades. Add billing/usage accounting only after the real cost model is known. Workspace membership does not replace Keel's own access-control model. For future SSO, explore upstream capabilities separately; do not weaken Keel's auth or inject credentials. For public self-service, perform a new security review (abuse, cost, provisioning races, tenant isolation, account recovery and resource deletion) before enabling signup.

## 12. Delivery milestones and acceptance criteria

### M0 — Research and scaffold
- Inspect existing repo and pinned upstream release. Document exact Hub CLI/install/health/registration behavior, OS support, and provider API signatures.
- Build TypeScript workspace, emulators, mock provider, shared contracts, CI lint/typecheck/test/build, example configs. No billable calls in default local tests.
- Document known compatibility gaps and assumptions. Verify native remote machine access and protected owner setup first; unsupported remote group/agent dispatch does not block this product. Record the pinned release and exact remote-access acceptance procedure before building cloud integrations.

### M1 — Auth, tenancy, mock lifecycle
- Bootstrap first workspace owner with explicit admin CLI. Uninvited authenticated identities have no access. Implement workspace picker and membership authorization, safe projections, default-deny rules.
- Dashboard and mock start/stop/readiness behavior with operations, idempotency, quota reservation, durable outbox and scheduled reconciliation.
- Tests: second workspace/second user, cross-tenant guessed ID and queries denied, viewer cannot start, stale/revoked membership denied, no client writes, duplicate and conflicting commands, stale generation and obsolete job ignored, mock operation failure and crash recovery.

### M2 — One real Hub, zero upstream modifications
- Produce and execute a reproducible infrastructure plan for an initial dedicated VM in the configured project without an operator approval checkpoint.
- Install pinned Keel Hub, secure first account, configure HTTPS/DNS, persistent data, unattended boot, and least-privilege IAM.
- Adopt resource, use portal to start, observe real readiness, open native Keel UI in new tab, sign in separately, pair two existing Keel installations and remotely open each machine's native Keel workspace from a browser on another device/network through the Hub. Verify an interactive action and reconnect after Hub stop/start. Cross-device agent dispatch is not required.
- Stop via portal; verify actual Compute state and that persistent disk and hostname remain. Restart; verify same accounts, pairings, history and Hub identity; devices reconnect under upstream behavior. Verify no blank Hub starts if data disk missing.
- Validate separate Keel auth, disabled registration, raw Hub port closed, certificate verification, no public SSH, and no privileged guest identity. Confirm VM compute billing stops; document residual costs, not a guarantee of zero bill.

### M3 — Reliability and persistent running state
- Hub remains running with no portal tab open, after sign-out, and after extended elapsed time. Use simulated clock advancement to verify no automatic shutdown occurs. Duplicate/retried work cannot stop a newer run; alert on failed explicit stops. No session-duration fields, extension controls, or shutdown timers are shipped.
- Test API accepted vs actual ready, VM capacity/start failures, failed health, failed stop, worker crashes after API call, duplicate/out-of-order jobs, external console start/stop, DNS/TLS failure, missing resources, and operations stuck in unknown state.
- Test orderly shutdown and restart with Keel data preserved; explicitly test stop during an active local agent task and document upstream recovery behavior without claiming it cancels local work.

### M4 — Multi-tenant expansion
- Implement automated provisioning with quota reservations, resumable steps and safe compensation; eligible owner/admin requests provision automatically without operator approval.
- Invite/revoke membership and validate second independent workspace/VM. Cross-tenant APIs, Firestore, provider resource selection, DNS and VM network access must be denied as designed.
- Test removal of last owner blocked, revoked actor cannot initiate or execute pending user-authorized work, duplicate provisioning cannot create extra VMs, resource drift does not lead to unauthorized mutation.
- Complete backup/restore tooling and operational runbook before enabling real additional users; verify interrupted owner setup resumes without duplicate resources and leaves public registration closed. Destructive deletion and public registration remain outside this delivery.

## 13. Required tests and operational deliverables

Unit tests: state transitions; roles and memberships; validation; quota reservations; idempotency and payload conflict; stable resource identity; operation generation; safe errors; provider mapping; retry behavior. Firestore Emulator: default deny, role matrix, scoped queries, malicious writes, transactional contention, outbox creation. Integration with fake provider: parallel commands, crash/replay, out-of-order observations, stale jobs, unknown states, capacity errors, provisioning compensation. Browser E2E: login/emulator auth, workspace switch, role controls, status, persistent running state, stop acknowledgement, open canonical URL. Run real smoke tests in a dedicated integration stage with a configured project/zone/resource allowlist, without additional operator approval; never run real mutations in ordinary CI.

Deliver source code, tests, README, local emulator commands, Firebase deploy commands, Terraform plan/apply instructions, bootstrap/adoption CLI, documented secrets/IAM requirements, VM boot/stop scripts or service configuration, version pinning, sample policy, security threat model, cost notes, and a recovery runbook. Include emergency manual stop, reconcile after console changes, access revocation in both systems, backup/restore, cert expiry recovery, stuck provisioning and rollback. Do not claim deployment if only mocks were tested. At each milestone report changed files, test commands/results, unverified assumptions and exact remaining tasks.

## 14. References to verify during implementation

- Keel README: https://github.com/xing-shuyin/keel/blob/main/README.md
- Device center and deployment: https://github.com/xing-shuyin/keel/blob/main/docs/device-center.md
- Collaboration constraints: https://github.com/xing-shuyin/keel/blob/main/docs/device-collaboration.md
- Keel Hub source: https://github.com/xing-shuyin/keel/tree/main/server/device-center
- Compute stop/start: https://docs.cloud.google.com/compute/docs/instances/stop-start-instance
- Compute lifecycle, retained resources and charges: https://docs.cloud.google.com/compute/docs/instances/suspend-stop-reset-instances-overview
- Compute startup scripts: https://docs.cloud.google.com/compute/docs/instances/startup-scripts
- Compute shutdown scripts: https://docs.cloud.google.com/compute/docs/shutdownscript
- Compute IAM: https://docs.cloud.google.com/compute/docs/access/managing-access-to-resources
- Firebase callable functions: https://firebase.google.com/docs/functions/callable
- Firebase task queue functions: https://firebase.google.com/docs/functions/task-functions
- Firestore security rules: https://firebase.google.com/docs/firestore/security/get-started
- Firebase Emulator Suite: https://firebase.google.com/docs/emulator-suite

## 15. Decisions and remaining inputs

Decisions made for this brief: one dedicated VM per Hub, workspace-scoped membership and quotas, invite-only onboarding, separate Keel login, native Keel deployment preferred, static IP/DNS, on-until-explicitly-stopped operation, and phased adoption followed by automated provisioning within this delivery. Owner-confirmed decisions: complete M0–M4; no additional operator approval gates for implementation/deployment; automatic shutdown rules deferred to follow-on work; remote access to the owner's machines is the primary workflow; workspace owners may complete initial Keel account creation. Engineering default: platform admin CLI creates workspaces and their first owners. Obtain actual Firebase/GCP project ID, billing account, DNS domain/zone, preferred region, machine preset, budget, Google sign-in identity and Keel release before a live deployment. Use placeholders locally and keep configuration outside source. The specification is based on source/document review, not a live installation; verify the pinned upstream service behavior and cloud permissions in M0/M2. If a blocker arises, prefer documented operational adaptations over modifying Keel.

**Definition of success:** The owner can sign into an always-accessible portal, start a stopped Keel Hub, use the original Hub in a separate tab, remotely access paired machines through Keel, and stop it without losing data. Users can be invited into isolated workspaces, owners/admins can provision Hubs automatically under resource quotas, and backup/restore and operational runbooks have been tested. A running Hub stays on until explicitly stopped. All M0–M4 acceptance criteria must be satisfied; one working Hub alone is not completion. No permanent compute process is needed merely to serve the management portal.
