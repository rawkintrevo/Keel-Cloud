# Keel Cloud

Keel Cloud is an invite-only Firebase control plane for dedicated, on-demand Keel Hubs. It owns workspace membership, lifecycle intent, safe infrastructure metadata and audit records; the Hub keeps its own account system, device credentials and persistent data.

## Current implementation

The repository now contains the deployed M0–M4 control-plane implementation and the remaining live acceptance work:

- React/Vite portal with login, workspace dashboard, member invitations and policy settings.
- Firebase callable commands for create/start/stop/refresh plus per-Hub domain assignment and DNS verification, with Zod validation, server-side role checks, idempotency receipts and disruption acknowledgement.
- Invitation acceptance/cancellation, workspace-scoped roles and durable rate limits, with structured lifecycle/audit logs and opt-in operational alert definitions.
- Firestore tenant projections and default-deny rules. Client writes are not allowed.
- Durable Firestore outbox with a mock provider, a Compute Engine REST provider, scheduled reconciliation and ownership-label checks. The deployed Compute path is enabled for the first controlled Hub acceptance; ordinary local tests make no billable calls.
- Hub-page worker requisitioning contracts and lifecycle paths for GCP Small/Medium/Large machines, with mock coverage and a separate opt-in machine provisioning flag. Manual Keel pairing remains in Keel; the portal does not handle pairing credentials.
- Admin ADC CLI for bootstrapping an owner/workspace and adopting a trusted pre-provisioned Hub.
- Keel `v0.128.0` deployment assumptions and protected owner-setup, backup, TLS and recovery runbooks.

The default local portal is deliberately mock-backed and makes no billable cloud calls. The Firebase portal is deployed at `https://keel.mapache.tools`; the first controlled real Hub is ready at `https://keel-hub.mapache.tools`, and a second isolated Hub has been provisioned stopped for acceptance. DNS verification, protected owner setup, closed registration and initial HTTPS/start-stop acceptance are complete for the first Hub. Hub lifecycles are owner-controlled; the first VM was running at the last remote check. Remaining hardening and live acceptance are tracked in [KEEL_CLOUD_COMPLETION.md](KEEL_CLOUD_COMPLETION.md).

## Local development

Requirements: Node.js 24.12.0 or newer, npm, and Firebase CLI. The pinned Keel package itself requires Node.js 22.19.0 or newer; Cloud Functions deploy with the Node.js 24 runtime.

```bash
npm install
cp .env.example .env
npm run build
npm run emulators
```

For the visual portal without emulators, run `npm run dev --workspace @keel-cloud/web`. Vite serves the local mock dashboard. `npm run test` runs provider and lifecycle unit tests. `npm run lint` and `npm run typecheck` are the CI checks.

To use Firebase Auth/Firestore locally, set `VITE_USE_MOCK=false`, fill the Firebase web config in `.env`, start the emulators, and enable the Google provider in the Firebase project/emulator setup. Use the admin CLI against the emulator to create test tenancy:

```bash
export FIRESTORE_EMULATOR_HOST=127.0.0.1:8080
export GCLOUD_PROJECT=demo-keel-cloud
npm run admin:bootstrap --workspace functions -- --uid test-owner --email owner@example.com --workspace demo-workspace
```

The web UI should be built before Hosting deploy. Firebase configuration uses `public/` as the Hosting output and `functions/` as the second-generation Functions source.

For an explicitly configured, read-only live acceptance pass, set the project,
zone, both managed instance names and both verified Hub hostnames, then run:

```bash
KEEL_LIVE_PROJECT_ID=your-project \
KEEL_LIVE_ZONE=us-central1-a \
KEEL_LIVE_FIRST_INSTANCE=keel-<hub-id> \
KEEL_LIVE_FIRST_HOST=keel-hub.example.com \
KEEL_LIVE_SECOND_INSTANCE=keel-<hub-id> \
KEEL_LIVE_SECOND_HOST=keel-hub-2.example.com \
npm run test:live:smoke
```

The live smoke only reads Compute, guest service, TLS, HTTPS health and
firewall state. It never starts or stops a VM, changes Hub registration, or
writes Firestore. Ordinary CI must continue to use the mock/emulator suites.

## Deployment boundary

No service-account key belongs in this repository. Use user ADC for the admin CLI and platform-managed identities after deployment. Before selecting `KEEL_PROVIDER=compute-engine`, configure the least-privilege IAM roles, a dedicated project/network and an isolated test Hub. A Hub hostname is entered per setup and DNS records are added manually; no Cloud DNS zone or monthly budget alert is required. Do not run automated provisioning against an arbitrary project or URL.

See:

- [Google MCP OAuth runbook](docs/google-mcp-oauth.md) — client creation, VM credentials, consent, refresh, MCP integration and troubleshooting.

- [docs/architecture.md](docs/architecture.md) — data boundaries and lifecycle design.
- [docs/operations.md](docs/operations.md) — setup, deployment, adoption, VM and recovery procedures.
- [docs/security.md](docs/security.md) — threat model and authorization rules.
- [KEEL_CLOUD_IMPLEMENTATION.md](KEEL_CLOUD_IMPLEMENTATION.md) — original delivery specification and acceptance checklist.
