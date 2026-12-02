# Security model

## Threat model

The control plane assumes a hostile authenticated user may guess workspace, Hub and operation IDs; replay or race callable requests; submit arbitrary cloud names/URLs/roles; have a revoked membership; or attempt to use browser Firestore writes. It also assumes a VM can be manually changed in the cloud console and that tasks can be duplicated or crash after a provider call.

The main protections are:

- invite-only bootstrapping through an ADC admin CLI; an Auth identity without active membership has no tenant access;
- Zod schemas and server-owned presets, verified per-Hub hostnames/TXT claims, projects, regions, images and machine types;
- active membership reads on each callable, not cached claims or a discovery index;
- owner/admin/operator/viewer role checks and last-owner protection;
- transaction-scoped idempotency receipts, one active operation, quota reservations and generation fencing;
- private resource metadata with workspace/hub labels and numeric identity checks before Compute mutations;
- safe error projections, structured correlation IDs and no Keel passwords, pairing credentials, model keys or transcripts in Firestore;
- worker machines receive no provisioning service account and keep Keel data/pairing credentials only on their retained persistent disk; the portal reports VM state but does not ingest pairing or execution credentials;
- default-deny Firestore rules and no client writes;
- HTTPS-only readiness verification with redirect rejection, DNS rebinding protection and a verified per-Hub hostname.

## IAM

Use separate deployment/provisioning and runtime identities. Runtime needs only Firestore/task execution plus the Compute permissions required for `instances.get`, `instances.start`, `instances.stop` and operation reads. Provisioning needs address/disk/instance create permissions and should be isolated in the dedicated managed-Hub project. Do not grant Owner or Editor, attach a broad guest service account, or place a service-account JSON key in the repository.

The VM should have no attached service account unless an explicitly required guest function has a narrow custom identity. SSH should use OS Login/IAP or a restricted operator path; do not expose internet-wide SSH. The raw Hub port `8790` is not a public ingress when Keel's supported HTTPS gateway or an external reverse proxy is used.

## Dependency review

The December 1, 2026 production audit (`npm audit --omit=dev`) reports 4 high, 0 moderate, 0 low and 0 critical findings. Direct remediation upgrades are Firebase Web `11.10.0`, Firebase Admin `14.5.1` and Zod `4.6.7`; the Functions/Admin tree now resolves the current gRPC release. The remaining findings are inherited through Firebase Web's `@firebase/firestore` / `@firebase/firestore-compat` packages, which pin the Node-only `@grpc/grpc-js` dependency to the `1.9.x` line. A blind override would violate the Firebase package range and was not applied. The browser build uses Firebase's browser modules; this residual dependency still requires review whenever Firebase publishes a compatible fix or the web SDK is upgraded.

## Revocation

Revoking a Firebase membership blocks portal commands immediately and prevents pending user-authorized work from passing worker revalidation. It does not revoke the separate Keel account or device credentials. Offboarding must use both the workspace member control and Keel's own account/device controls.

## Known live checks

The first controlled Hub has verified its project/zone/ownership labels, DNS TXT/A records, HTTPS certificate and `/health` identity, closed registration, IAP owner setup, protected portal access, start/stop lifecycle, orderly guest shutdown, dedicated VPC/firewall boundary and absence of public raw port `8790`/SSH ingress. On December 2, 2026, an isolated browser loaded the native Device Hub page over HTTPS and an origin-valid registration probe returned `403 Registration disabled`; its `/health` response reported Keel `0.128.0`, `service: pi-device-hub`, `status: ok` and `allowRegistration: false`. The six-hour certificate renewal timer and successful renewal service run were also verified; long-stop renewal remains untested. Its lifecycle is owner-controlled; the VM was `RUNNING` at the last remote check and its persistent disk/static IP are retained.

A second independent workspace was provisioned through the same server-side path. Its VM, disk and reserved IP carry distinct workspace/Hub ownership labels and the VM is stopped while its DNS and protected owner setup remain pending. No second Hub was left running as part of this acceptance step.

Still required before calling the full M0–M4 acceptance complete: a second authenticated remote pairing, long-stop certificate renewal, late-result/console-drift drills, a second-tenant network-negative test, and resolution of the upstream canceled-task cleanup edge case. A scoped interactive WebSocket/device task and an active-task interruption/recovery drill were completed on the paired workstation, and a real backup was restored and verified on the isolated VM on December 2, 2026; the isolated VM's public DNS/TLS path remains intentionally pending. These remaining checks require an explicitly selected second test resource and, for pairing, owner participation; no passwords or pairing secrets should be sent in chat.
