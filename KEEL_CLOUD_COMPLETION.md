# Keel Cloud completion handoff

Updated December 2, 2026. This is the step-by-step completion record for `KEEL_CLOUD_IMPLEMENTATION.md`, not a claim that every live acceptance test has passed. The portal is deployed and both Hubs are DNS/TLS-ready with protected owner setup complete. One real workstation has been installed, paired, exercised through the device directory, verified to reconnect after a Hub outage, and verified to execute a tightly scoped remote task; the remaining work is explicitly separated into automated evidence and live acceptance. No monthly budget alert is part of this plan by owner decision.

## Current state and evidence

- React/Vite, shared contracts, callable handlers, Firestore rules, mock and Compute adapters, an outbox worker, admin CLI, Terraform examples, and runbooks exist.
- Per-Hub domain setup now has a server-side hostname validator, unique tenant claim, TXT challenge, manual A-record instructions, DNS verification callable, `dns_setup_pending` workflow state and portal controls. The portal is hosted at `keel.mapache.tools`; the first Hub is `keel-hub.mapache.tools`, and later Hubs accept a different manually configured hostname.
- The live portal can be deployed at Firebase Hosting's default HTTPS domain without waiting for portal DNS. Automated VM provisioning is enabled and the first controlled Hub has been provisioned, DNS-verified, protected-owner-verified and TLS-verified.
- Lifecycle jobs now carry lease tokens, fence observations/completions, preserve the first verified `startedAt`, maintain an idempotent running reservation, health-check refreshes, and support an explicit stop while provisioning has not produced a VM.
- Build, lint, typecheck, the current unit-test suite, Functions/Firestore emulator discovery, Terraform formatting, and the deployed Functions artifact passed during the implementation session.
- These checks do not verify authorization races, production installation on arbitrary images, multi-role browser authorization, a second real device, or the full provisioning workflow.
- At the last remote check, project `keel-mapache-tools-asdf` had billing enabled, a default Firestore database in `nam5`, deployed rules/indexes, enabled deployment/Compute/DNS APIs, and Web app `1:717059435546:web:5513b090ff75ef6b3875a3`.
- Firebase Hosting and Functions are deployed in project `keel-mapache-tools-asdf`. The portal is live at [https://keel-mapache-tools-asdf.web.app](https://keel-mapache-tools-asdf.web.app). The first Hub `a7641fa8-8769-4a8a-952a-2095493f2f15` has a managed VM, persistent disk and reserved static IP; DNS verification, protected owner setup and HTTPS readiness have succeeded. The VM was `RUNNING` at the last remote check; its desired lifecycle state remains owner-controlled.
- The scheduled reconciler directly processes due outbox jobs. The optional Firestore-create Eventarc dispatcher is not deployed because Eventarc service-agent propagation prevented reliable creation; the Cloud Tasks endpoint remains available for explicit dispatch.
- The deployed server configuration now has `KEEL_ENABLE_LIVE_PROVISIONING=true` for the first controlled Hub acceptance, enforces App Check on callable Functions, and uses the dedicated `keel-functions` runtime identity plus the separate `keel-provisioner` Compute identity. The first Hub is assigned to the verified hostname `keel-hub.mapache.tools`, with VM `keel-a7641fa8-8769-4a8a-952a-2095493f2f15`, disk `keel-disk-a7641fa8-8769-4a8a-952a-2095493f2f15` ready, and static IP `34.67.104.1`. The existing `keel.mapache.tools` CNAME remains the portal's Firebase Hosting record.
- A second live workspace `mapache-keel-isolation` and Hub `e586203a-fb96-4656-8439-b408c44e629e` were created through the same owner-scoped provisioning path. Its VM `keel-e586203a-fb96-4656-8439-b408c44e629e`, persistent disk `keel-disk-e586203a-fb96-4656-8439-b408c44e629e` and static IP `34.45.69.204` were created with matching ownership labels. The owner entered the DNS records, protected owner setup completed, registration is closed, HTTPS is healthy, and the Hub is currently running.
- Ignored local deployment files are populated for project `keel-mapache-tools-asdf`; the Functions environment is set for the first controlled live-provisioning run while the frontend keeps its separate Firebase configuration.

The deployed Functions are `ACTIVE` under `keel-functions@keel-mapache-tools-asdf.iam.gserviceaccount.com`. Current live revisions include `processlifecycletask-00025-dar`, `reconcilelifecycle-00026-rid`, `sethubdomain-00020-xad` and `verifyhubdomaincall-00019-huf`; both lifecycle Functions and the scheduler use a 540-second timeout/deadline, and the scheduler `firebase-schedule-reconcileLifecycle-us-central1` is enabled every minute. The first Hub create operation and second Hub provisioning both retained their VMs, disks and static IPs without leaving a VM running unexpectedly. Hosting and the portal hostname return HTTP 200 with the no-store root response. The configured Firestore composite indexes are `READY`. Firebase App Check is registered for the current Web app with a reCAPTCHA Enterprise site key restricted to both `keel-mapache-tools-asdf.web.app` and `keel.mapache.tools`, and callable enforcement is enabled in production.

Current first-Hub state: `keel.mapache.tools` resolves through the Firebase Hosting CNAME for the portal. The Hub's TXT challenge and A record resolve correctly to `34.67.104.1`, and the portal's **Verify DNS** action has succeeded. Protected owner setup has been completed and registration is closed. At the last remote check, the VM was `RUNNING`, the reconciler was active, and the portal's running reservation was present. HTTPS `/health` returned 200 while the VM was running. The owner may stop it explicitly when finished.

Additional live checks on December 2, 2026: the native Device Hub page loaded over the verified HTTPS hostname in an isolated Chrome target; `/health` reported Keel `0.128.0`, `service=pi-device-hub`, `status=ok`, the assigned instance identity and `allowRegistration=false`; an origin-valid registration probe returned `403 Registration disabled`; invalid unauthenticated account access returned `401 Authentication required`; the certificate matched the hostname and was valid through March 1, 2027; public TCP probes to SSH and raw `8790` were filtered; the enabled six-hour renewal timer triggered a successful `certbot renew` run with exit status 0 and both HTTPS gateway services remained active. A real local Keel `0.128.0` installation on `tower3` paired as device `fa1654b8-e86e-487e-b81b-cbac06651e6b`, reported `connected:true`, listed through `/api/device-center/devices`, and received a valid device-open ticket. After the first Hub VM was stopped and started, the paired client reported `connected:false` during the outage and `connected:true` after HTTPS health returned. With execution temporarily enabled, an isolated shared-room task was dispatched over the Hub to that device, wrote/read `remote-pair-acceptance.txt`, returned the exact expected text `keel-remote-paired-ok`, and completed. A second bounded task was running when the first Hub VM was stopped; the device disconnected, the task did not write its marker, the Hub restarted it as interrupted, and restarting the dedicated local Keel process flushed `Execution safely halted on device process restart to prevent duplicate side effects.` with no active lease. Execution was then returned to `false` and the temporary Bot was disabled. Keel `0.128.0` currently leaves that canceled task with `stopConfirmed:false`, so normal room deletion reports `ACTIVE_TASKS`; no executable Bot or test file remains, but the temporary test room is retained as a documented upstream cleanup defect. A second installation and renewal across a long-stop interval still require acceptance.

Current second-Hub state: the owner `trevor.d.grant@gmail.com` owns the independent `mapache-keel-isolation` workspace. DNS verification, protected owner setup, closed registration and HTTPS readiness have succeeded. The Hub is currently `observedState=running`, `desiredState=running`, `workflowState=ready`, `domainStatus=verified`, with resource identity and static IP persisted. The remaining second-workspace live acceptance is pairing a second installation and exercising browser role/tenant selection; no DNS or sudo action is pending.

## Inputs and decisions

The following owner decisions supersede conflicting DNS and budget requirements in the original implementation specification and older runbooks:

- Host the portal at Firebase's supplied Hosting domain with HTTPS initially.
- Use `keel.mapache.tools` for the portal and `keel-hub.mapache.tools` for the first actual Keel Hub.
- Make a per-Hub domain part of setup. Future friends/clients can enter a different domain, with manual DNS configuration initially. Automated subdomain creation and Cloud DNS delegation are deferred and are not release prerequisites.
- Portal deployment, sign-in, workspace onboarding, and setup progress must not wait for DNS. Show a persisted `dns_setup_pending` stage until DNS and HTTPS verification succeed; normal Hub access remains unavailable until all readiness/setup checks pass.
- Do not configure monthly budget alerts or request a budget threshold. Keep explicit-stop behavior, quotas, cost notices and operational failure alerts.
- The owner reports Google sign-in is already configured. Verify it works; do not ask the owner to configure it again without evidence of a problem.

These are agreed requirements, not claims that the code already supports them.

Discover configuration and permissions from the configured project before asking the owner to supply them again. Use `us-central1` / `us-central1-a` and `e2-small` as initial engineering defaults unless evidence or the owner requires otherwise. The implementation specification already authorizes deployment and managed resource creation; routine steps do not need another approval checkpoint.

Inputs that may require the owner:

1. Manual DNS changes when the first Hub is ready: supply exact records for `keel-hub.mapache.tools` for the owner to enter in Squarespace. No DNS credentials or delegation are required. For later Hubs, request the intended domain during their setup.
2. The Google account that should own the first workspace. The CLI operator was `trevor.d.grant@gmail.com`, but confirm its intended product role before granting it workspace ownership. Obtain the actual Firebase Auth UID after sign-in; a Google email is not a UID.
3. An operational alert recipient if it cannot be established from workspace configuration. This is for failed stops/stale operations, not monthly budget alerts.
4. Owner participation in creating the separate Keel owner account through the protected setup UI, and access to two existing Keel installations for remote-access acceptance testing. Never request passwords or pairing secrets in chat.

Use the pinned upstream HTTPS gateway if verified compatible. Choosing its implementation is engineering work, not a required user preference. No local sudo action is presently identified; if one becomes necessary, supply the exact command, host, purpose, and expected effect.

## Owner actions to use the live rollout

1. Open the deployed portal at [https://keel.mapache.tools](https://keel.mapache.tools) and sign in with `trevor.d.grant@gmail.com`. The `mapache-keel` workspace, owner membership and invitation/sign-in flow are already working.
2. The Hub is already DNS-verified and ready. Start it from the Hub card and wait for the portal to show running/ready.
3. Open `https://keel-hub.mapache.tools` and sign in with the separate Keel owner account created during protected setup. The portal login and Keel login are intentionally separate.
4. The first real installation is already paired and has passed a representative device-directory/open action, a stop/start reconnect test, and a scoped interactive task. Pair a second existing installation when one is available. The test process remains isolated to `/home/rawkintrevo/keel-cloud-pair-test/workspace`; execution is currently disabled; do not send credentials or pairing secrets in chat.
5. Stop the Hub from the portal when finished. It has no automatic elapsed-time shutdown.
6. The remaining release evidence is live hardening: approval of the second installation pairing, long-stop certificate renewal, multi-role/second-workspace browser acceptance, and resolution/documentation of the upstream canceled-task cleanup edge case. The second independent workspace, isolated backup restore, one interactive WebSocket/device task, and an active-task stop/recovery drill are complete. No monthly budget alert or sudo action is required from you.

## 1. Repair lifecycle and worker correctness before real mutations

Primary files: `functions/src/services/commands.ts`, `functions/src/services/worker.ts`, `functions/src/providers/compute-engine.ts`, `packages/contracts/src/index.ts`.

- [x] Fix the Compute readiness signal: observations now report a running VM as provider-ready, while the worker still requires the HTTPS health probe. Secured owner setup remains a separate readiness gate; refresh uses the same health verification.
- [x] Fence every result commit, not just the initial worker read. Observation, completion, cancellation, and quota changes check the active operation, generation and job lease transactionally. Live crash/race testing remains.
- [x] Implement lease ownership tokens and fence job completion/retry updates. Renewal and long-running provider-step alignment still need live failure testing.
- [x] Poll persisted provider operation references and observe actual VM state before resubmitting effects. Honor retry delays and terminal errors, and surface `needs_attention` without deleting data or implicitly stopping the VM. Live Compute failure/timeout testing remains.
- [x] Handle Stop during provisioning before a resource exists. Late provider-result recovery and stop-during-upstream-owner-setup still require live/fake-provider crash tests.
- [x] Record the provider's post-provision observation and start new Compute VMs stopped. Portal readiness still remains blocked until DNS, protected owner setup and HTTPS health are independently verified.
- [x] Make reservations per-Hub and idempotent. Start reservation, stop release, cancellation release and missing-resource reconciliation update Hub, workspace usage and platform usage atomically. Live crash/replay testing remains.
- [x] Recheck membership, role, workspace lifecycle, resource ownership, and policy at execution. Pending user commands, including stop, recheck active membership before provider effects; reconciliation uses explicit system authority. Live revocation-after-submit testing remains.
- [x] Authorize receipt replay and reject payload conflicts for create as well as start/stop. Membership is checked before old receipts are returned to revoked users. Payload normalization and live replay tests remain.
- [x] Add reconciliation for provider drift and outstanding operations. Due pending/retry/stale-lease jobs are bounded and managed Hubs are observed without automatic shutdown. The live console-drift test verified observed state changes but exposed missing running-capacity accounting; its earlier description as fully passing was incorrect. Reconciliation now transactionally reserves capacity for externally started Hubs and releases it on observed stop/missing, preserving desired state. Emulator coverage verifies repeated external start/stop observations count exactly once at workspace and platform levels and cursor pagination reaches stale Hubs beyond the first page. Live failure/starvation and large-scale provider-drift testing remain.
- [x] Extend lifecycle worker runtime limits to cover bounded provider steps. A live second-Hub provisioning run exposed the default 60-second scheduler timeout while Compute startup/stop was still in progress; the durable job recovered on retry without duplicate resources. Both lifecycle Functions and the Scheduler attempt deadline now use 540 seconds.
- [x] Preserve the first verified `startedAt` and reject fenced observation writes. Provider observation ordering still needs a dedicated integration test.

Acceptance: concurrent starts reserve once; duplicate jobs release once; delayed start completion cannot overwrite stop; a crash after each provider call recovers the same resources; unhealthy running Hubs remain stoppable; manual console changes appear; simulated elapsed time never creates a shutdown.

## 2. Enforce resource identity and safe adoption

Primary files: `functions/src/providers/compute-engine.ts`, `functions/src/cli/admin.ts`, `functions/src/services/worker.ts`.

- [x] Verify project, workspace, Hub, ownership labels, and numeric instance identity before mutations. Missing Compute identity blocks live mutation, and ownership is checked in the provider boundary and worker.
- [x] Persist adoption observations, including numeric identity and actual state. Reserve running capacity for an adopted running VM.
- [x] Add transactional deterministic resource claims for app-created instance/disk/address identities. Adoption of arbitrary pre-existing disk/address aliases still needs explicit claim coverage.
- [x] On resource-create conflicts, validate the existing static-address description and disk/VM ownership labels before reuse. Attachment topology and transactional resource claims remain live-hardening work; a matching name or HTTP 409 alone is not accepted.
- [x] Handle provider operation errors even when the initial operation is already DONE. Persist real provider operation references and reject missing references instead of treating request IDs as completed operations.
- [x] Validate admin CLI IDs and origin URLs. Optional fields are omitted rather than written as `undefined`.
- [x] Replace the reconcile CLI placeholder with a working, bounded reconciliation operation and structured output. Provider drift reconciliation remains a separate live-hardening task.

Acceptance: a replaced VM with the same name is never mutated; cross-workspace private resource mismatches fail closed; duplicate adoption fails without overwriting usage; missing resources appear accurately in the portal.

## 3. Finish native provisioning and protected owner setup

Primary files: `functions/src/providers/compute-engine.ts`, `functions/src/services/worker.ts`, `infra/scripts/`, `infra/terraform/`.

- [partial] Reverify pinned Keel `0.128.0` CLI/service/registration behavior from upstream source and disposable installations. A disposable local install verified the pinned CLI's install/status/start/stop/uninstall behavior and closed-registration setting; both live Hubs verified service identity, health endpoint and closed registration; the isolated VM completed package installation and startup recovery. The first disposable-VM image exposed an interrupted/broken `dpkg` base-image condition that required repair before rerunning startup; second-installation and long-stop acceptance remain.
- [x] Install a supported Node runtime before invoking npm. The current Ubuntu startup script installs Node 22 when it is absent; the isolated VM completed Node `22.23.5`/npm `10.9.9` installation and Keel `0.128.0` installation. The generated startup script now checks the JSON `installed` value rather than treating a successful `keel hub status --json` command as proof that the Hub is installed. The control-plane CI/developer toolchain requires Node 24.12.0 or newer because the deployed Firebase Admin dependency tree includes packages with that engine requirement, while the pinned Keel package itself requires Node 22.19.0 or newer.
- [x] Run Keel under a dedicated unprivileged account with a persistent data/home path and correct ownership. User systemd-session/linger behavior still needs live acceptance.
- [x] Establish the disk device name explicitly and wait for it. Format only an identified new disk, fail closed when it is missing, and mount it before startup; the first Hub retained its disk, identity and data across a real stop/start cycle.
- [x] Use a dedicated VPC/subnet and tested tenant isolation; live provisioning now refuses blank/default-network configuration. Terraform defines the dedicated network, no guest management service account, OS Login/IAP access, required tags, and only required ingress. The shared-only Terraform apply and a no-change real plan both passed; creating a second tenant VM and performing live isolation testing remains.
- [x] Persist each provisioning step and created resource before advancing. The worker renews its lease, records address/disk/instance progress, and resumes deterministically after interruption; compensation for newly created unused resources and data-preserving recovery remain live acceptance work.
- [x] Implement protected registration and owner setup. Startup installs the Hub with `--https=off --allow-registration=true` on loopback only, enables user-service linger, and retries the pinned upstream HTTPS gateway after DNS/ACME become available. The first Hub completed IAP owner creation, registration closure and server-side setup verification.
- [x] Add owner-visible setup instructions and a resumable backend workflow. Persist `awaiting_owner_setup`, release lifecycle workers while waiting, reuse the same VM/disk, and expose **Verify owner setup** only to owners/admins. Timeout/close-without-delete behavior remains a live acceptance test.
- [x] Verify server-side that the managed VM is running, the owner setup endpoint reports `service: pi-device-hub`, `status: ok`, `allowRegistration: false`, and the pinned HTTPS health probe succeeds before opening normal portal access. Both live Hubs returned these exact health properties; their lifecycle state remains owner-controlled.
- [x] Implement manual per-Hub domain setup before TLS activation: owner/admin callable, validated UI field, persisted hostname/stage, TXT challenge, unique domain claim, manual A-record instructions from the reserved IP, and retryable verification. TLS issuance/renewal remains a live acceptance task.
- [x] Replace the single configured DNS suffix/generated hostname assumption across contracts, commands, health checks and CLI with verified per-Hub domain ownership. Hostname validation, IP/private-target rejection, unique claims, TXT ownership, assigned-IP verification, SSRF/DNS-rebinding protection and redirect rejection are implemented; live DNS/TLS acceptance remains.
- [x] Support setup before DNS propagates. `dns_setup_pending` is persisted, no placeholder canonical URL is published, resources are retained, and the portal exposes Stop/cancel while provisioning. Live charge messaging and resume testing remain.
- [partial] Complete the remaining TLS/live-network hardening: the paired workstation established and maintained an authenticated `wss://keel-hub.mapache.tools/device-connect` connection, the device-open flow successfully used that live pairing to issue an access grant, and a scoped interactive task completed over the paired connection. Both Hub hostnames now pass manual DNS verification, certificate validation, HTTPS health and the read-only network-boundary smoke; the VPC firewall allows only 80/443 publicly and does not allow raw 8790 or public SSH. A long-stop renewal cycle and a long-lived interactive task remain untested.
- [x] Configure orderly shutdown and test the actual flush/stop path without claiming it drains remote agent tasks. A systemd lifecycle guard stops the Hub before the Keel user manager is torn down; a real Compute Engine stop/start cycle logged `Hub stop completed`, preserved the persistent disk and Hub identity, and returned healthy HTTPS after restart.
- [x] Keep Terraform ownership separate from app-created resources. Shared IAM/network prerequisites are Terraform-managed; the first Hub remains application-managed, and a real `terraform plan` reports no changes with the live project values.

Acceptance: interrupted install/setup resumes without extra VMs; public registration is never exposed unclaimed; setup completion is independently verified; reboot retains accounts, pairings and history; missing data mount prevents blank startup; stopped VM retains its hostname/disk.

## 4. Complete membership, API and IAM protections

Primary files: `functions/src/services/invitations.ts`, `functions/src/index.ts`, `functions/src/auth/`, `firestore.rules`.

- [x] Prevent admins from revoking peer admins.
- [x] Invitation acceptance reads existing membership before replacement, revalidates inviter authority and workspace lifecycle, refuses active-member replacement, and supports owner/admin cancellation of pending invitations.
- [x] Keep single-use consumption transactional; emulator service smoke tests cover duplicate/parallel acceptance, verified-email mismatch, expiry, cancellation and absent display names without invalid Firestore writes. Live Auth/browser acceptance remains.
- [x] Move callable parsing inside safe error handling, enable an explicit production App Check switch, and add durable Firestore-backed rate limits for lifecycle commands, refreshes, Hub creation, invitations and member changes. Rejected-command audit coverage remains.
- [x] Configure frontend App Check and enforce it on production callables with an explicit emulator path. A reCAPTCHA Enterprise site key is registered for the current Firebase Web app and the deployed frontend initializes it with auto-refresh; production Functions have `ENFORCE_APP_CHECK=true`. Browser callable verification remains part of live acceptance.
- [x] Assign separate restricted lifecycle and provisioning identities. Terraform defines separate Functions and provisioning service accounts, a custom least-privilege Compute role, and token impersonation from Functions to provisioning; the shared IAM apply and all 15 deployed Function identities were verified live. No Owner/Editor runtime role is required by the design.
- [x] Add scoped policy read/update APIs and safe policy projections, preserving global platform limits and keeping updates owner-only. Live browser and audit-history testing remains.

Acceptance: unauthenticated/uninvited/viewer/cross-tenant callers cannot mutate; revoked pending actors cannot execute new effects; last owner cannot be removed or overwritten by invites; clients cannot write private or safe projection documents; direct unauthorized task calls fail.

## 5. Complete the web application and emulator wiring

Primary files: `apps/web/src/App.tsx`, `apps/web/src/lib/firebase.ts`.

- [x] Implement workspace selection and a visible Hub selector for all subscribed permitted Hubs. The selected workspace/Hub still needs browser revocation and multi-tenant acceptance testing.
- [x] Subscribe to authoritative current membership, clean up listeners on workspace/auth changes, and clear stale tenant state on revocation. Viewers/operators use an own-member read instead of listing all members. Browser revocation testing remains.
- [x] Add explicit listener errors and loading states. Invitation acceptance errors are shown on the access-pending screen.
- [x] Subscribe to the latest operation and show actionable pending/error/setup states. Unknown, provisioning and missing states are not labeled as stopped. Start now changes to a disabled `Starting…` button with a spinner until the command returns or the lifecycle state updates.
- [x] Gate Open Hub on recent verified readiness, secured setup, valid HTTPS canonical URL and no pending stop. Readiness age is checked on render, normal new-tab links are used, and the ready Hub card exposes a copy-address control.
- [x] Allow authorized Stop during startup/setup and prevent duplicate Stop requests while a stop is already observed in progress. Server/UI invalid-state behavior still needs browser acceptance testing.
- [x] Implement server-backed policy settings with owner-only updates and platform-limit enforcement. Owner/admin audit history is rendered from the workspace audit collection; viewer/operator access is intentionally restricted.
- [x] Wire Auth, Firestore and Functions emulators behind `VITE_USE_FIREBASE_EMULATORS=true`.
- [x] Make production missing-config behavior explicit; the live build shows configuration-required instead of silently creating demo-owner access.
- [x] Add a Playwright mock-portal gate for keyboard focus, labels, responsive layout, dashboard navigation and sign-out-safe local state. Live Auth sign-in, workspace switching across multiple memberships and revocation clearing remain browser acceptance work.

## 6. Finish backup, recovery, observability and CI

- [x] Harden tar backup/restore wrappers: backups require `KEEL_BACKUP_QUIESCED=YES`, refuse source nesting, write checksums/metadata with private permissions, reject unsafe archive paths and require an empty restore destination. Release/service verification and retention still need live execution.
- [x] Restore to a validated empty isolated destination; reject unsafe paths and accidental overlays. On December 2, the real backup at `/var/lib/keel-hub-backups/real-20261202-154157` was checksum-verified and restored with `restore-keel-hub.sh` to the empty sibling directory `/var/lib/keel-hub-restore-20261202-154157` on the separately provisioned isolation VM. The restored data contained `version:2`, 1 account, 1 device, 0 rooms and 2 sessions; the restored service returned the expected `/health` identity, registration remained disabled (`403`), unauthenticated account access remained protected (`401`), and the original `/var/lib/keel-hub` stayed unchanged. The isolation VM is stopped again. The restore was verified over loopback because its DNS/TLS setup is intentionally still pending; public restored-Hub HTTPS/WSS remains untested.
- [x] Add structured operation logs and opt-in Cloud Logging/Monitoring metrics and alert policies for failed stops, needs-attention jobs and resource drift. Notification delivery and retention behavior remain live operational checks. Omit monthly budget notifications per owner instruction.
- [x] Implement controlled upgrade and rollback procedures using backups and pinned versions; preserve user data. `infra/scripts/upgrade-keel-hub.sh` creates a complete backup before installing one exact release, and `infra/scripts/rollback-keel-hub.sh` quarantines the failed data directory before restoring into an empty destination. Live execution remains unverified.
- [x] Fix GitHub Hosting workflows to install Node/dependencies and run lint, typecheck, unit tests, Firestore rules/service/command emulator smoke tests, Playwright mock-browser tests and the full build before deploy.
- [x] Verify isolated Functions deployment installation. The current Cloud Build deployment succeeded with the shared contracts bundled into `functions/lib/index.js`; repeat this gate when changing package/dependency layout.
- [x] Review dependency audit findings and remediate relevant vulnerabilities deliberately. The production dependency set uses Firebase Web 11.10.0, Firebase Admin 14.5.1 and Zod 4.6.7; the current audit reports 4 high findings, all through Firebase Web/Firestore's pinned Node gRPC dependency. No blind force override was applied because npm's suggested Firebase downgrade is breaking; the residual upstream findings are recorded in `docs/security.md`.
- [x] Correct README, architecture/security claims and `docs/acceptance.md` to match tested behavior. The docs distinguish the live Compute path from mock/local evidence, distinguish outbox retry from drift reconciliation, and retain explicit live-verification gaps.

## 7. Test and deploy in vertical slices

### Local automated acceptance

Add emulator and fake-provider integration suites for the fixes above, not only more schema tests. Cover two workspaces/users, guessed IDs and collection queries, viewer/operator/admin permissions, revocation, invite replay/owner preservation, parallel quota reservations, payload conflicts, lease expiry, provider failures, late results, missing resources, and crashes after every external effect. Ordinary CI must use a demo project/emulators and make no billable Compute calls.

Run sequential build-dependent checks:

```sh
npm ci
npm run build
npm run typecheck
npm run lint
npm test
npm run test:emulator
npm run test:emulator:services
npm run test:emulator:commands
npm run test:emulator:worker
npm run test:e2e
npm audit --omit=dev
terraform -chdir=infra/terraform fmt -check
```

Reproducible emulator and browser scripts now cover Firestore rules, invitation transactions, lifecycle command idempotency/authorization, end-to-end mock-worker lifecycle fencing/recovery, external-drift reservation accounting and the mock portal. On December 2, 2026, build, typecheck, lint, 10 unit tests (including the Compute startup-script regression test), Firestore tenant, invitation-service, command-service and worker lifecycle emulator smoke tests, and all 3 Playwright mock-portal tests passed; the browser suite includes the disabled `Starting…`/`aria-busy` assertion and ready-state copy-address control. Backup safety and operational-script smoke checks also passed. The live read-only smoke passed for both Hub hostnames, including HTTPS health, certificate SANs, 80/443-only public exposure, instance labels, guest identity/mount/service state, closed registration and version. The same day, an isolated Chrome browser loaded the native first-Hub Device Hub page and live API probes confirmed closed registration and protected account access. The preceding run also passed `terraform validate`, `terraform plan` with the live project values (`No changes`) and the backup/restore and operational-script smoke checks. `npm audit --omit=dev` remains non-zero with the four documented upstream high findings. Terraform format checks are not Terraform validation or live plan verification.

### Portal deployment

1. [x] Reinspect project, Web app, existing deployments, APIs and billing using explicit project `keel-mapache-tools-asdf`.
2. [x] Retrieve Web SDK config; put web build values in ignored environment files and server values under Functions configuration. Set `VITE_USE_MOCK=false`, Firebase values, and the actual Hosting origin. Keep secrets out of Vite variables and source control.
3. [x] Verify the already-configured Google provider and authorized domains, configure App Check, and bootstrap the intended owner by verified Firebase UID. `trevor.d.grant@gmail.com` resolves to Firebase UID `wdn7TGTiaFWOP0DmyCgp2tRtxrt1`; its `mapache-keel` owner membership and workspace records were verified, and App Check is registered/enforced.
4. [x] Deploy rules/indexes, Functions and Hosting. The portal is live at `keel.mapache.tools`; live provisioning is enabled for the first controlled Hub, which has a managed VM, ready disk, reserved static IP, verified DNS/TLS and closed registration. The latest deployment has 15 active Functions and Hosting returned HTTP 200.
5. [partial] Verify sign-in, owner access, invitation flow, role enforcement and task delivery in the browser. Owner sign-in, owner setup, DNS verification and start/stop were exercised; the paired workstation, device-open flow and one real interactive device task are live-verified, while multi-role invitation enforcement and second-workspace browser selection still need evidence.

Deployment evidence:

- Hosting: [https://keel-mapache-tools-asdf.web.app](https://keel-mapache-tools-asdf.web.app) returned HTTP 200 after the December 2 release; the root response returns `Cache-Control: no-cache, no-store, must-revalidate`, and the deployed bundle includes the audit-history and copy-address UI.
- Functions: all 15 Gen 2 endpoints are `ACTIVE` in `us-central1`, including `cancelInvitationCall`, `processLifecycleTask`, and `verifyHubSetupCall`; current lifecycle/domain revisions include `processlifecycletask-00025-dar`, `reconcilelifecycle-00026-rid`, `sethubdomain-00020-xad` and `verifyhubdomaincall-00019-huf`, with `KEEL_ENABLE_LIVE_PROVISIONING=true`, 540-second lifecycle timeouts and a scheduler running every minute under the dedicated `keel-functions` identity. The startup-script regression test is included in the deployed Functions build.
- Firebase rules/indexes: deployed.
- The three new `jobOutbox` composite indexes were accepted by Firestore and reached `READY`; no index error was reported.
- Artifact cleanup: Functions Artifact Registry retention policy set to 30 days.
- No monthly budget alert was configured, per owner instruction.

### Live M2–M4 acceptance

1. [x] Secure and operate the already-provisioned dedicated Hub at `keel-hub.mapache.tools`: DNS ownership, protected owner setup, closed registration, HTTPS health, and a portal start/stop cycle are complete. CLI adoption is not required for this application-created Hub; adoption remains for separately pre-provisioned Hubs.
2. [partial] Pair two existing Keel installations. One real installation (`tower3`) is paired, the device-directory/open flow succeeded, the client reconnected after a first-Hub VM stop/start, and a scoped interactive task completed on that device. A second isolated client is running on tower3 at `127.0.0.1:8789`; its fresh pairing request is awaiting owner approval in the isolation Hub. No sudo is required.
3. [partial] Confirm persistent accounts, pairings, history, disk/instance identity, hostname, disabled public registration, TLS/WSS, closed raw port/public SSH, and restricted guest/runtime identities. Both Hubs now pass the read-only live smoke for identity, HTTPS, certificate SAN, public ports, guest mount/service state, registration closure and version; the first Hub and isolated restore verified account/device/session data and one completed interactive task; long-stop renewal evidence remains.
4. [partial] Test failed startup/health/stop, late results, console drift and restart after extended shutdown. The active remote-agent stop drill is complete: stopping the Hub disconnected the device, no test side effect was written, and the restarted local agent recovered the lease as an interrupted task without duplicate execution. The upstream task remains `stopConfirmed:false`, which blocks normal cleanup of the temporary room; late-result, console-drift, elapsed-time and long-stop tests remain.
5. [partial] Exercise automated creation/resume in the second independent workspace `mapache-keel-isolation` with its own VM, disk, static IP and manually entered domain. The automated creation path, durable retry/recovery, DNS entry, protected owner setup, identity labels, HTTPS readiness and running final state are live-verified. Second-device pairing, pending/mistyped DNS, duplicate domain claims, resumption and domain changes, plus cross-tenant browser/API/Firestore/provider/network negatives, remain.
6. [partial] Restore an actual backup on an isolated VM and verify usable recovered data. The real restore and data/service checks are complete; alerts, emergency stop and reconciliation drills remain.
7. Record remaining defects and exact evidence for every M0–M4 criterion. Remove only newly created unused resources whose ownership/data status is established; never delete user data as automatic compensation.

## Definition of done

The owner can use the deployed portal to start, access and stop an unmodified Keel Hub with persistent data; one real workstation is paired, reconnects after a Hub outage, completes a scoped interactive task and safely recovers an interrupted active task; both live Hubs pass the read-only network/guest smoke; and a real backup has been restored and verified on an isolated VM. The full definition of done is not yet met: approval of the second installation pairing, invited-user role enforcement, long-stop renewal, several failure/isolation drills and the upstream canceled-task cleanup edge case still need resolution or evidence. Compilation, a mock demo or a successful deployment command alone is insufficient.
