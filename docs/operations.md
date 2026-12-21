# Operations runbook

## Pinned upstream facts

The integration was checked against Keel `v0.128.0` on 2026-12-01. Keel requires Node `22.19.0` or newer; the current control-plane toolchain requires Node `24.12.0` or newer because the deployed Firebase Admin dependency tree includes packages with that engine requirement. Deployed Cloud Functions use the Node `24` runtime. The independent Hub uses `keel hub` commands, keeps data in a separate Hub directory, defaults to loopback port `8790`, and exposes `/health` with `service: "pi-device-hub"`, `status: "ok"`, and `allowRegistration`. The supported setup commands are `hub install --https=off --allow-registration=true`, `hub status --json`, and `hub restart --allow-registration=false`; Linux boot without an interactive login requires systemd user-service linger. The upstream HTTPS gateway is installed by the VM retry service after the public DNS A record and ACME challenge are available.

Keel source and deployment references:

- https://github.com/xing-shuyin/keel/releases/tag/v0.128.0
- https://github.com/xing-shuyin/keel/blob/v0.128.0/docs/device-center.md
- https://github.com/xing-shuyin/keel/blob/v0.128.0/docs/device-center-deployment.md

## Required configuration before live deployment

Fill these outside source control:

| Value | Why it is required |
|---|---|
| Firebase/GCP project | Hosting, Auth, Firestore, Functions and Compute ownership |
| Billing account | VM, disk, static IP, snapshots, egress, Tasks and logs cost money; no monthly budget alert is configured by owner decision |
| Dedicated zone/region and approved image | Capacity and allowlisted provisioning |
| Hub hostname | Entered per Hub; DNS records are added manually in Squarespace or the relevant DNS provider |
| Notification destination | Failed stop, stale operation and drift alerts |
| Owner Google identity | Admin CLI bootstrap and invite acceptance |

Do not use the default provider against a live project without these values. `.env.example` intentionally uses the mock provider. Automated provisioning does not require a Cloud DNS managed zone: the portal issues a per-Hub TXT challenge and shows the reserved static IP for a manual A record.

## Current project state

The configured Firebase project is `keel-mapache-tools-asdf` (`keel-mapache-tools`). Its default Firestore database is in `nam5`, with the default-deny rules and invitation index deployed. Billing is enabled, and the Compute Engine and Cloud DNS APIs are enabled. A Firebase Web app named `Keel Cloud web` exists with app ID `1:717059435546:web:5513b090ff75ef6b3875a3`.

Hosting is live at `https://keel.mapache.tools` (Firebase's supplied URL is also available), with 15 active Gen 2 Functions and a one-minute scheduled reconciliation job. Live provisioning is enabled for the first controlled Hub. The control-plane Hub record `a7641fa8-8769-4a8a-952a-2095493f2f15` is `ready` with `desiredState=running`, `observedState=running`, `domainStatus=verified` and `registrationClosed=true`; its managed VM is `RUNNING`, its 30 GB persistent disk is `READY`, and its reserved static IP is `34.67.104.1`. The Hub hostname is `keel-hub.mapache.tools`; the existing `keel.mapache.tools` CNAME remains pointed at Firebase Hosting. The independent `mapache-keel-isolation` Hub `e586203a-fb96-4656-8439-b408c44e629e` is also `ready`, `desiredState=running`, `observedState=running`, DNS/TLS verified and registration-closed at `keel-hub-isolation.mapache.tools` with static IP `34.45.69.204`. Both Hubs pass `npm run test:live:smoke` with explicit live variables. DNS verification, protected owner setup, HTTPS certificate issuance and a portal start/stop cycle are complete. No `sudo` action is required for the repository or Firebase setup.

## Firebase deploy

```bash
npm install
npm run build
cp .env.example .env.local       # fill VITE_FIREBASE_* and VITE_PUBLIC_APP_ORIGIN
cp .env.example functions/.env  # set KEEL_PROVIDER and server-side GCP values
firebase use <project-id>
firebase deploy --only firestore,functions,hosting
```

Verify the already-configured Google sign-in provider and authorized Hosting domain, then enable App Check for production callable traffic after the first emulator verification. Functions use ADC/platform credentials. No static key is required.
The dedicated network, IAM, and guest startup path are configured, so `KEEL_ENABLE_LIVE_PROVISIONING=true` is deployed for the first controlled Hub. The first Hub has already been created; its DNS, protected owner setup and HTTPS readiness are complete, and its Compute resources are retained across explicit owner-controlled stop/start operations. The VM is left running only when needed for live acceptance.

The portal is hosted at `keel.mapache.tools`, whose Squarespace CNAME must remain pointed at Firebase Hosting. The first Hub uses `keel-hub.mapache.tools`; enter that hostname in the Hub card, click **Save domain**, add the displayed TXT challenge at `_keel-cloud.keel-hub.mapache.tools`, add A `keel-hub` → `34.67.104.1`, and choose **Verify DNS**. A custom portal domain is not a prerequisite for deploying or signing in to the portal.

## Bootstrap and adopt

The first membership is created by an operator, not by “first user wins” logic:

```bash
gcloud auth application-default login
GCLOUD_PROJECT=<firebase-project-id> npm run admin:bootstrap --workspace functions -- --email <verified-google-email> --workspace <opaque-workspace-id> --name "Owner workspace"
```

The bootstrap CLI resolves the Firebase Auth UID server-side from that verified Google email after the owner signs in once; a UID can be supplied instead when already known.

Adopt only a pre-provisioned, exclusively owned Hub after verifying its numeric Compute identity, labels, HTTPS certificate, disabled registration and data directory:

```bash
KEEL_PROVIDER=compute-engine npm run admin:adopt --workspace functions -- \
  --workspace <workspace-id> --hub <opaque-hub-id> --instance <vm-name> \
  --project <managed-project> --zone <zone> --url https://<hub-hostname> --ip <static-ip>
```

The CLI refuses non-HTTPS URLs (except local `mock://` tests). It never accepts shell text, image URLs, service accounts or arbitrary network configuration.

## Explicit lifecycle controls

Start has no duration and never schedules an automatic stop. Stop requires an acknowledgement because devices and active collaboration can be interrupted. The platform releases running quota only after observed Compute state is stopped. Emergency operator stop, after checking labels and the exact zone:

```bash
gcloud compute instances stop <instance-name> --zone=<zone>
```

Then run a portal refresh/reconciliation. Never stop an unlabeled or unrelated instance as compensation.

The guest also installs a systemd lifecycle guard for the managed Hub. It runs the supported `keel hub stop` command before the Keel user manager is stopped, then flushes filesystems. This protects Hub data during a VM stop/reboot; it does not claim that remote-agent tasks are drained. The Google Compute Engine shutdown-script fallback is intentionally not used because it runs after the user manager and can race the service stop.

## Remote task interruption and recovery

An active remote-agent task is not guaranteed to drain when the Hub VM stops. In the December 2, 2026 acceptance drill, the paired device disconnected when the first Hub stopped; the task wrote no test side effect, and restarting the dedicated local Keel process recovered the lease as an interrupted task with the report `Execution safely halted on device process restart to prevent duplicate side effects.` The device then reconnected normally. Keep execution disabled after a bounded acceptance test unless an operator intentionally wants to run another task.

Keel `0.128.0` can retain a canceled, terminal task with `cancelRequested=true` and `stopConfirmed=false` after this outage/restart sequence. The Hub then correctly refuses normal room deletion with `ACTIVE_TASKS`, even though the device has no active lease. Do not edit Hub JSON/WAL files by hand; leave the Bot disabled and preserve the evidence until an upstream fix or an approved maintenance procedure is available. This is distinct from the managed Hub's VM shutdown guard and is not evidence that a remote task was cleanly canceled.

## Protected Keel owner setup

During provisioning the Hub is `awaiting_owner_setup`, not ready. The startup script keeps the Hub service on loopback and does not expose raw port `8790`. An owner/admin starts the VM from the portal, then uses the generated IAP tunnel command:

```bash
gcloud compute ssh <instance-name> --project=<project-id> --zone=<zone> --tunnel-through-iap -- -N -L 18790:127.0.0.1:8790
```

Keep that tunnel open, browse to `http://127.0.0.1:18790`, and create the first Keel owner directly in the upstream UI. In a second terminal, close registration with:

```bash
gcloud compute ssh <instance-name> --project=<project-id> --zone=<zone> --tunnel-through-iap --command='sudo -u keel env HOME=/var/lib/keel-hub keel hub restart --allow-registration=false'
```

Return to the portal and choose **Verify owner setup**. The callable re-observes the managed VM and verifies the pinned HTTPS `/health` response reports closed registration before setting the workflow to `ready`. The owner password must never be entered into this portal, startup metadata, Firestore or logs. Before normal access, verify the public endpoint is HTTPS, registration is closed, `/health` identifies `pi-device-hub`, WebSocket upgrades work, and raw `8790`/SSH are not public.

## Backups and restore

Backup is explicit maintenance, not an implicit shutdown policy. For a running Hub, tell users the interruption window, stop/quiesce it, copy the entire Hub data directory and service configuration, then restore the previous running state. A stopped Hub may be backed up without changing desired state. Preserve permissions and the same upstream release; `device-hub.json` alone is insufficient because append-only logs contain the rest of the data.

```bash
KEEL_BACKUP_QUIESCED=YES sudo infra/scripts/backup-keel-hub.sh /var/lib/keel-hub /var/backups/keel-hub-YYYYMMDD
sudo infra/scripts/restore-keel-hub.sh /var/backups/keel-hub-YYYYMMDD /var/lib/keel-hub keel
```

Restore first to an isolated VM with no competing writer, verify the service identity, accounts, pairings, history, TLS and `/health`, and only then use the backup for owner data. Do not delete an original disk during recovery.

Run the local safety smoke before changing the backup wrappers:

```bash
npm run backup:smoke
```

This verifies checksum validation, restored content, non-empty destination rejection and the source-nesting guard. A real isolated-VM restore was also completed on December 2, 2026; its public DNS/TLS path remains separate because that isolation Hub is intentionally still pending DNS setup.

## Recovery signals

- `needs_attention` / ownership mismatch: block mutation and repair the private resource record; never reset to a blank Hub.
- zonal start failure: retain the disk and hostname, surface capacity error, and choose an approved zone or retry after capacity is available.
- health failure: show `running / unhealthy`; do not auto-stop or restart-loop.
- failed stop: keep running/unknown state, alert, and use the exact-label emergency stop only after verification.
- certificate expiry: renew through the supported Keel HTTPS gateway or approved external proxy before marking ready.
- stuck owner setup: close the temporary registration window, preserve progress, and resume on the same disk.

## Controlled Keel upgrades and rollback

Upgrades are pinned, operator-run maintenance operations. Keep the Hub stopped or explicitly quiesced, create a complete backup, install one exact `keel-agent` version, restart with registration closed, and verify `keel hub status --json` plus the public health URL before declaring success. Keep the backup until the post-upgrade validation window is complete.

```bash
KEEL_UPGRADE_QUIESCED=YES \
  PI_DEVICE_HUB_DATA_DIR=/var/lib/keel-hub \
  KEEL_HEALTH_URL=https://<hub-hostname>/health \
  sudo infra/scripts/upgrade-keel-hub.sh 0.128.1 /var/backups/keel-hub 0.128.0
```

If the new release fails validation, stop/quiesce the Hub and use the exact backup created by the upgrade. Rollback preserves the failed data directory under a timestamped quarantine path rather than deleting it, restores into an empty destination, reinstalls the original pinned release and verifies status before returning the Hub to service:

```bash
KEEL_ROLLBACK_CONFIRMED=YES KEEL_ROLLBACK_QUIESCED=YES \
  PI_DEVICE_HUB_DATA_DIR=/var/lib/keel-hub \
  sudo infra/scripts/rollback-keel-hub.sh \
    /var/backups/keel-hub/keel-hub-before-0.128.1-<timestamp> 0.128.0
```

These scripts are locally syntax-checked but have not been run against a live Hub. Do not remove the quarantine or the original backup until accounts, pairings, history, TLS, `/health` and remote access have been verified.

## Read-only live acceptance smoke

For a configured project, run `npm run test:live:smoke` with explicit
`KEEL_LIVE_PROJECT_ID`, `KEEL_LIVE_ZONE`, both managed instance names and both
verified Hub hostnames. The check verifies the pinned Keel health contract,
closed registration, certificate hostname coverage, public 80/443-only
reachability, managed resource labels, the unprivileged guest service,
persistent data mount, systemd linger and the IAP-only SSH firewall. It makes
no lifecycle, Firestore or Hub configuration changes.

## Connect an existing Ubuntu desktop

Log in with **Ubuntu on Xorg** and open a terminal as your normal desktop user.
You need sudo access for desktop packages, build tools and npm if missing.
The installer keeps its own Node.js 24.24.0 runtime under `~/.local/share/keel-desktop`.

```bash
curl -fsSLo setup-keel-desktop.sh https://raw.githubusercontent.com/rawkintrevo/Keel-Cloud/main/infra/scripts/setup-keel-desktop.sh
bash setup-keel-desktop.sh
```

The installer adds X11 capture and input tools, installs Keel 0.128.0 with
the repeated-pointer fix, and enables a user service at graphical login.
Open http://127.0.0.1:8788 on that desktop. In Device Center, connect an
existing Hub using its HTTPS URL and approve the new device in the Hub.
Each desktop gets its own workspace and pairing data under `~/keel-desktop`.
Keep the data private. Desktop control and task execution can give the Hub
access to your logged-in account. Only enable them for a trusted Hub.

The installer stops if it finds an existing installation or port 8788 is
busy. To diagnose startup, run `systemctl --user status keel-desktop` and
`journalctl --user -u keel-desktop -n 50`. To stop the device and disable
automatic startup while keeping its data, run
`systemctl --user disable --now keel-desktop`.

## Managed worker machines

The portal can provision GCP worker VMs from a Hub page when `KEEL_ENABLE_MACHINE_PROVISIONING=true`. Worker creation is separate from Hub provisioning and uses fixed product presets: Small (`e2-medium`, shared CPU, 4 GiB), Medium (`e2-standard-2`, 8 GiB), and Large (`e2-standard-4`, 16 GiB). Each worker has a 20 GiB boot disk and a retained 30 GiB balanced persistent data disk. The machine service account list is empty; the VM does not receive the provisioning identity.

Workers install the pinned `keel-agent` release and run the main Keel web application on loopback port `8787` under the unprivileged `keel` user. The startup script refuses to start when the persistent disk is missing and does not reset the data directory. Worker ingress uses the IAP SSH source range and the `keel-machine` tag; the application port is not public. The existing Terraform SSH rule must include this tag before live workers are enabled.

The portal reports infrastructure state only. A running worker is not considered paired or ready to execute. Pairing is completed manually in Keel using the normal “connect existing Hub” flow and the Hub URL shown in the machine instructions. The portal never receives pairing codes, Keel passwords, device credentials, model keys, skills, or execution permissions.

For the first rollout, access to the unpaired worker UI requires an administrator-granted GCP IAP/OS Login path. After the worker is running, use the exact command supplied by the administrator for the selected project, zone, and instance:

```text
gcloud compute ssh <machine-instance> --project <project> --zone <zone> --tunnel-through-iap -- -N -L 8787:127.0.0.1:8787
```

Open `http://127.0.0.1:8787` locally, choose the normal Keel device-center option to connect an existing Hub, enter the managed Hub URL, and complete approval in Keel. The tunnel command is an operational template; replace placeholders and verify the worker's exact instance name before use. Firebase workspace membership does not grant this GCP access automatically. Do not expose port `8787` publicly or widen IAP/OS Login permissions without a separately reviewed access feature.

Stopping a worker can interrupt active work. The portal requires disruption acknowledgement. Worker data and pairing credentials remain on the persistent disk across stop/start; disks and reserved external resources can continue to incur charges while the VM is stopped. There is no user-facing delete or rebuild operation. If provisioning fails after a disk or VM exists, preserve the private resource record and reconcile it using ownership labels before any operator cleanup.

## Web build configuration

The Firebase initialization module is tracked source. Its values come from Vite environment variables, not generated TypeScript. Set the GitHub Actions repository secret `KEEL_WEB_ENV` to the production `VITE_*` lines shown in `.env.example`, with real Firebase web configuration, `VITE_USE_MOCK=false`, and `VITE_USE_FIREBASE_EMULATORS=false`. Both hosting workflows write this secret to ignored `.env.local` immediately before building. A missing secret fails the build explicitly.

Vite embeds `VITE_*` values in the browser bundle. Only include public Firebase web configuration and client flags; never include service-account keys, provider credentials, or server secrets. PR previews use this configuration too and therefore target the configured Firebase backend.

## Device UI persistence fix

Issue #7 is implemented in the Keel runtime fork. See [the pinned artifact build and validation gate](keel-device-persistence.md). Merging the Cloud integration does not deploy the fix; both Hub and device runtimes require the reviewed artifact or a future upstream release.

## Worker Pi bootstrap and package configuration (#8)

GCP startup metadata and `infra/scripts/create-local-vm.sh` now use the same renderer, `functions/src/providers/machine-startup.ts`. The local helper creates an Ubuntu 24.04 libvirt VM and renders the script from current compiled sources; it is an explicit provisioning command, not part of tests. The GCP disk is addressed by its attached device name `keel-machine-data`. Local mode (`KEEL_DISK_MODE=local`) uses the VM filesystem and does not format or probe an attached data disk.

Both modes bind the persistent `/var/lib/keel-machine` directory at `/home/keel`, set the `keel` account's login shell to Bash, and seed missing shell profiles without replacing existing ones. Ubuntu's seeded `.profile` includes `$HOME/.local/bin`; customized profiles must retain that path. Systemd and setup scripts receive the path explicitly and do not rely on `.profile`.

The sequence is:

1. Prepare storage and the `keel` account/home.
2. Stop and disable any existing machine service for the duration of setup. Install/validate Node >=22.19 and npm, then Keel using the existing release setting.
3. Complete native `node-pty` compatibility setup if required. This is separate from Pi packages and application configuration. The local `fix-keel-x11-input.py` workaround is not invoked by this bootstrap and is not assumed to apply to other Keel releases.
4. Install Pi as `keel` through the owner-requested `curl -fsSL https://pi.dev/install.sh | sh`, with `pipefail` and no controlling terminal. Verify `/home/keel/.local/bin/pi --version`.
5. Install the maintained package list through Pi's own installer, then run the initial-configuration hook.
6. Write the systemd unit and enable/start `keel-cloud-machine.service` only after all required steps succeed.

The Pi installer was inspected on December 4, 2026: it requires Node >=22.19, defaults to a managed installation under `$HOME/.pi/agent/install`, selects a writable user bin directory from PATH, and can prompt through `/dev/tty`. Setup provides `/home/keel/.local/bin` first and uses `setsid --wait` to avoid that prompt during interactive reruns. No root home or root npm configuration is inherited. The installer currently resolves the latest Pi release on first install; the isolated installation check installed Pi 1.8.0. This is not a fixed-version Pi rollout.

### Packages and reruns

Edit `MACHINE_PI_PACKAGES` in `functions/src/providers/machine-pi-setup.ts` to add a package (`id`, confirmed `source`, `revision`). The initial entry runs **`pi install npm:pi-web-access`**, recovered from the owner's `pi-code-fun/build-glue/setup.sh` and the demand/launch combine setup scripts. It was also executed successfully in an isolated test home; existing custom settings and the auth file survived installation and reruns.

The emitted scripts live at `/usr/local/lib/keel-cloud/pi-runtime.sh` and `pi-packages.sh`, so generated startup metadata and Firebase bundles need no extra untracked asset files. Setup runs them under `keel` with a clean environment and persistent home. A working user-local Pi is verified and retained on rerun; it is not automatically updated or reinstalled. Package completion markers live in `~keel/.local/state/keel-cloud/pi-packages/<id>.<revision>` and are created only after success. Completed entries are skipped, preserving later user package/config changes. To intentionally reinstall/update a managed entry, bump its revision in a reviewed change or remove its marker inside the guest and rerun package setup as `keel`. An unversioned source resolves the current package on that explicit reinstall; ordinary VM boots do not update it.

Pi manages its own `~keel/.pi/agent/settings.json` merge; bootstrap does not replace settings, authentication files or pairing data. A deleted marker requests another Pi install, while a removed package with a retained marker is treated as a deliberate user customization.

### Initial defaults versus explicit configuration updates

`functions/src/providers/machine-initial-configuration.ts` emits `/usr/local/lib/keel-cloud/initial-configuration.sh`. It creates `~keel/.config/keel-cloud/initial-config.sh` only if absent. That user-owned hook is initially a no-op and runs once, after packages and before service start; success is marked in `~keel/.local/state/keel-cloud/initial-config-v1.done`. A failed hook leaves no marker and stops bootstrap. Put idempotent, create-if-missing defaults in the hook; do not replace user configuration wholesale.

Editing a completed hook does not implicitly change settings on reboot. To explicitly apply it again within the guest:

```sh
sudo -iu keel bash /usr/local/lib/keel-cloud/initial-configuration.sh --update
```

For a configuration update that needs a service restart, perform that restart separately after checking the result. Full automated Keel configuration is deferred; this issue establishes the hook, not a new config authority.

Systemd optionally reads `/home/keel/.config/keel-cloud/service.env`. When needed, deliver this file separately inside the guest (for example over its authenticated SSH connection), owned by `keel:keel` with mode `0600`. Use systemd `KEY=value` syntax, not shell commands. Do not override bootstrap's HOME, PATH or data-directory settings. Never embed credential values in generated startup scripts/cloud metadata, package entries, source control or logs. No credential injection is implemented here.

### VM-local Google MCP token helper (#9)

Use the [full Google MCP OAuth runbook](google-mcp-oauth.md) for first-time setup, current verification status, file ownership, MCP compatibility, reconnect/revocation and troubleshooting.

Worker setup installs `/usr/local/lib/keel-cloud/google-mcp-token.mjs`. Configure these three values in `/home/keel/.config/keel-cloud/google-oauth.env`, owned by `keel` with mode `0600`:

```ini
GOOGLE_OAUTH_CLIENT_ID=your-client-id
GOOGLE_OAUTH_CLIENT_SECRET=your-client-secret
GOOGLE_OAUTH_REDIRECT_URI=http://127.0.0.1:8765/oauth/callback
```

Use literal, unquoted `KEY=value` lines; this file is read as data, never executed. The same environment variables are also accepted and override file values. For a Google Web application OAuth client, register the exact redirect URI in Google Cloud Console. This helper listens inside the VM at that address, so use an HTTP loopback address (`127.0.0.1` or `localhost`) with an explicit port of 1024 or higher and open consent in the VM browser. A hosted Mapache callback URL must be replaced with this registered VM-local callback. Existing Desktop JSON files remain supported as a fallback. Then run:

```sh
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs connect
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs status
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs refresh
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs disconnect --revoke
```

`connect` starts a short-lived loopback callback on `127.0.0.1`, opens the consent URL when `xdg-open` is available, and prints the same URL for a Chrome session inside the VM. It validates OAuth state and PKCE before saving the refresh token. Refresh credentials and the short-lived access-token cache stay in the persistent Keel home with mode `0600`; neither is placed in startup metadata, Firestore or logs. `refresh` uses an inter-process lock, so concurrent MCP launches make one token request. `disconnect --revoke` asks Google to revoke the local grant and removes both local credential files.

Point an existing Google Workspace MCP server at the helper with a wrapper entry in the user's Pi/Keel MCP configuration. Replace the command and arguments below with the MCP server already installed in the VM:

Continuous renewal requires the MCP server to support Mapache's `GOOGLE_MCP_TOKEN_SOCKET` protocol: on an unauthorized Google request, POST `/google/token` to that Unix socket, read `accessToken` from the JSON response, and retry once. The wrapper keeps this private socket open only for the lifetime of its MCP child. A server that only reads `GOOGLE_MCP_ACCESS_TOKEN` at startup cannot pick up refreshed tokens while running. No MCP server is installed by this helper.

Refresh, connect and disconnect serialize through Linux `flock` (provided by bootstrap's `util-linux`). Failed Google revocation leaves local credentials in place and reports failure so it can be retried. Plain `disconnect` removes authorization locally without requesting Google revocation. Revocation can affect other grants associated with the same Google OAuth project.

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "/usr/bin/node",
      "args": [
        "/usr/local/lib/keel-cloud/google-mcp-token.mjs",
        "exec",
        "--",
        "node",
        "/path/to/google-workspace-mcp/server.mjs"
      ]
    }
  }
}
```

An unconnected VM continues to boot; the wrapper reports `Google is not connected; run connect first` only when the MCP command is used. The initial consent flow requires a Chrome or Chromium session that can reach the VM's loopback callback. Installing or supervising a desktop browser remains an explicit machine prerequisite.

### Checks and local operation

Unit tests execute the generated shell sections in temporary directories: both disk modes, persistent profile preservation, package/configuration reruns and failures, and stopping before service enablement when package/configuration fails. The real Pi installer and `pi-web-access` command were also run twice in an isolated home without changing the host user's Pi configuration. No GCP or libvirt VM was created for validation.

For an explicitly requested local VM:

```sh
infra/scripts/create-local-vm.sh my-keel-worker
```

After connecting to the created guest, wait for `sudo cloud-init status --wait`, then check `sudo systemctl is-active keel-cloud-machine` and `sudo -iu keel pi --version`. GCP startup logs and local `/var/log/cloud-init-output.log` expose setup failures. Reruns intentionally keep the service disabled if a required step fails; fix the error and rerun bootstrap before starting it. Chrome/desktop installation remains an explicit prerequisite for the Google consent flow described above.
