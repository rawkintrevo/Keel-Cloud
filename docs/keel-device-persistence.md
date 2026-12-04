# Hub device browser persistence (issue #7)

The implementation is in the Keel runtime fork: [rawkintrevo/keel PR #1](https://github.com/rawkintrevo/keel/pull/1), commit `9af13cb1703c350fdab077e2ed70e3849b4f0589`. It branches from fresh upstream `main`, which was tag `v0.130.1` (`4021a6a8f21436874706436c2aa3a1f84abdc0b5`). The confirmed defect also exists in the currently deployed Cloud baseline, `0.128.0`.

This is an upstream UI/wrapper fix. Merging this Cloud PR alone does not change deployed behavior. Both the Hub serving the wrapper and the device serving the UI need the patched runtime. The Firebase management UI, provisioning release defaults, running services, and production data are unchanged.

## What persists

The fork's [storage inventory and contract](https://github.com/rawkintrevo/keel/blob/9af13cb1703c350fdab077e2ed70e3849b4f0589/docs/portal-storage.md) records every audited key family, owner, scope, lifetime and exclusion. The implementation covers named themes and `none`, display/layout/input/sound/notification/TTS/currency preferences, prompt history, recent navigation, composer fallback and canvas drafts. Parent storage is scoped to stable account/device identity; project/conversation IDs remain in the relevant keys or records. Access-ticket renewal does not change that identity.

The sandbox remains opaque. Only an explicit key allowlist crosses the bridge, with source/origin checks and bounded records. Tokens and plugin permission grants are excluded. Session-only keys stay session-only. Reconstructible session-list caches are repopulated from the server. Startup waits for restoration before evaluating application modules; timeout or malformed records disable writes for that frame so defaults cannot replace saved data.

Ordinary composer drafts retain server synchronization. Newer server text and deletion watermarks win over older recovery copies; sent-message timestamps suppress stale recovery. Group/device paths retain their distinct synchronization behavior. Local composer recovery expires after 30 days. Canvas retains its existing revision conflict checks and explicit save/export behavior. Browser recovery is bounded and is not a replacement for server saves or exports.

## Build an artifact without deployment

From a clean checkout of this Cloud branch:

```sh
infra/scripts/build-keel-persistence.sh /tmp/keel-persistence-artifacts
```

Prerequisites: Git, bash, tar, sha256sum, npm and a compatible Node installation (use Node 24.15+ or the upstream supported Node 22 line). The script clones the exact fork commit, installs its locked build dependencies without lifecycle scripts, and builds the web/server app. It verifies the published `keel-agent@0.130.1` tarball against a checked-in SHA-512 integrity digest, then replaces only `dist/server`, `dist/shared`, `dist/packages` and `web/dist`. Native assets, CLI files and install hooks come from that matching release. The result has an explicit prerelease version and source-commit metadata, plus a SHA-256 checksum.

This is a pinned, repeatable source integration; byte-for-byte archive reproducibility is not promised because the upstream build uses timestamps. It avoids producing a source-only package that lacks the published native runtime. It performs no global install, npm publication, service restart, or cloud mutation. Build output should remain outside the repository.

The artifact is `keel-agent-0.130.1-cloud.7.9af13cb1703c.tgz`. Review the fork PR first. After merge, the pinned commit remains valid; if review changes the code, update the pin and artifact version before rebuilding.

## Validation and release gate

Completed on the implementation branch:

- 129 focused unit/hook/contract tests covering the bridge, allowed keys, isolation, legacy themes, invalid/oversized messages, storage/quota failures, timeouts, draft reconciliation, persisted deletion watermarks and concurrent saves.
- Chrome browser harness using the actual theme hook and actual wrapper script inside an opaque sandbox: named/none, reload/reopen, a simulated logout/login with renewed ticket, account/device isolation, representative preference/recovery records and direct access control.
- Full upstream build and static CI profile: formatting, lint, protocol sync, locale checks, and web/server/desktop/mobile types.
- Cloud artifact builder executed from a fresh clone; archive inspection verifies the compiled bridge and app assets are included.

The browser harness uses an authentication lifecycle fixture, not a real paired Hub account. Before closing #7 or selecting a production release, install the reviewed artifact on an explicitly authorized test Hub **and** test device, then perform the issue's authenticated logout/login and draft/canvas steps. Verify normal pairing and native runtime startup as part of that test. This also tests the baseline upgrade from 0.128.0 to 0.130.1. No live installation or deployment is authorized by this PR.

Use the existing backup/rollback procedure before any later approved runtime upgrade. Do not merely change `keelRelease` to the prerelease string: this artifact is not published to npm, and the current bootstrap installs registry versions. A production rollout needs either an upstream published release containing the fix, or a separately reviewed artifact-delivery change. Issues #8 and #9 can proceed after these PRs are reviewed and merged; this PR does not absorb their bootstrap work.
