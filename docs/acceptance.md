# Acceptance checklist

This checklist distinguishes locally verified behavior from live infrastructure work. The first production Hub domain and protected Keel owner setup are complete; the second independently provisioned Hub now also has verified DNS, HTTPS, protected owner setup and closed registration. One real workstation is paired, has passed a Hub stop/start reconnect test, has completed one scoped interactive task, and has passed an active-task stop/recovery drill; a real backup has been restored on an isolated VM. The remaining live items are second-client approval, extended-stop renewal evidence and the documented upstream canceled-task cleanup edge case.

| Milestone | Implemented | Verified |
|---|---|---|
| M0 scaffold/research | Workspace, strict TypeScript, pinned Keel assumptions, emulator config, mock provider, Terraform boundary and runbooks | `npm run build`, `npm run typecheck`, `npm run lint`, `npm test`, Functions/Firestore emulator load, Terraform format check |
| M1 auth/tenancy/mock lifecycle | Invite-only membership model, roles, default-deny rules, idempotent commands, quotas, outbox, reconciliation and mock lifecycle | Unit tests, Firestore rules/service/command smoke tests, deployed rules; live browser role flow remains |
| M2 adopted Hub path | ADC bootstrap/adopt CLI, Compute provider, HTTPS health contract, resource labels and stable identity checks | First managed VM/disk/static IP provisioning, TLS issuance, registration closure, health identity, persistent disk/identity across stop/start, initial portal start/stop, one real remote pairing/reconnect, and one scoped interactive task are verified; a second installation remains |
| M3 persistent lifecycle | On-until-stopped semantics, generation fencing, durable task dispatch, leases, retries, external-state observation and safe errors | Mock/provider tests and emulator function discovery; live stop/start, orderly guest shutdown, and active-task interruption/recovery are verified; capacity, drift, late-result and long-stop tests remain unverified |
| M4 provisioning/membership/operations | Server-generated VM resources, transactional global/workspace quotas, invitation UI, revoke/cancel flow, durable rate limits, protected owner-setup callable, backups, Terraform and recovery runbook | Portal and 15 Functions are deployed; both live Hubs pass the read-only live smoke (health, TLS, labels, guest service, firewall and public-port boundary); first VM provisioning, DNS/TLS, owner bootstrap, closed registration, App Check/IAM configuration, second-tenant VM/disk/IP creation with durable retry recovery, one real pairing/reconnect, one scoped interactive task, active-task interruption/recovery, and isolated-VM restore are verified. Multi-role browser flow, second pairing approval, extended-stop renewal and the documented upstream canceled-task cleanup edge case remain. |

The default local provider is `mock`; no billable VM is created by ordinary local tests. Live provisioning is enabled in production for the first controlled Hub acceptance. The first Hub record is `ready` with a managed VM, ready persistent disk, reserved static IP, verified DNS/TLS and closed registration; the VM is owner-controlled and may be running during live acceptance. Portal deployment does not wait for Hub DNS or HTTPS configuration.

## Commands run

```text
npm run build
npm run typecheck
npm run lint
npm test
npm run test:emulator
npm run test:emulator:services
npm run test:emulator:commands
npm run test:emulator:worker
npm run test:e2e
npm run backup:smoke
npm run ops:syntax
npm run test:live:smoke  # explicit live variables; read-only
npm audit --omit=dev  # expected non-zero: 4 inherited high Firebase/Firestore findings
firebase deploy --only firestore
firebase deploy --only functions,hosting
terraform -chdir=infra/terraform fmt -check
terraform -chdir=infra/terraform validate
terraform -chdir=infra/terraform plan -input=false -var-file=<live-values>
```

Latest local run on December 2, 2026: build, typecheck, lint, 10 unit tests (including the Compute startup-script regression test), Firestore tenant, invitation-service, command-service and worker lifecycle emulator smoke tests, and 3 Playwright mock-portal tests passed. The browser gate includes the disabled `Starting…` button and `aria-busy` assertion. The live second-Hub provisioning run verified durable retry recovery and a stopped final VM. An isolated Chrome target loaded the native first-Hub Device Hub page; live probes verified the Keel health identity, closed registration, HTTPS certificate and filtered raw ports, and the six-hour renewal timer completed successfully. One real workstation was paired, opened through the device directory, reconnected after the first Hub VM stop/start, completed a scoped shared-room task that wrote and read an isolated test file, and passed an active-task stop/recovery drill without writing its marker or retaining a local lease after agent restart. A real backup was restored on the isolated VM and its account/device/session data and service health were verified without changing the original data directory. Backup safety smoke, operational-script syntax, Terraform formatting/validation and a live-value Terraform plan (`No changes`) passed. The Hosting release returned HTTP 200 plus the no-store root HTML response on both configured domains. The production audit reported 4 high upstream Firebase/Firestore gRPC findings and no moderate, low or critical findings; see `docs/security.md`.
