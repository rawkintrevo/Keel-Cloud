# Google OAuth on Keel worker VMs

This runbook covers the VM-local token helper shipped with worker bootstrap. It authorizes a Google account and renews access tokens for a compatible Google MCP server. The helper does **not** install a Google MCP server, register its tools, or configure Google APIs automatically.

## Current verified state

On December 4, 2026, the helper on `aboriginal-armadillo` reported `connected` after the owner completed consent. This verifies local credential/cache state; `status` does not contact Google. A real Google MCP tool call, refresh after live token expiry, and stop/start persistence have not yet been verified. Automated tests cover simulated renewal while an MCP child stays running, concurrent refresh, callback state rejection, file permissions, and failed revocation.

The OAuth client was newly created for Keel in project `keel-mapache-tools-asdf`; it is not Mapache's client. Its registered redirect is `http://127.0.0.1:8765/oauth/callback`. The downloaded client file is stored on the development host at `secrets/keel-google-oauth-client.json`. It is private and ignored by Git. Credentials were delivered to Aboriginal Armadillo; the stopped GCP worker was not configured. Hubs do not need these credentials.

## Files and ownership

| Location | Purpose | Permissions |
| --- | --- | --- |
| Host repository `secrets/keel-google-oauth-client.json` | Original Google client download, retained for administration | directory `0700`, file `0600` |
| VM `/usr/local/lib/keel-cloud/google-mcp-token.mjs` | Installed helper | root-owned, `0755` |
| VM `/home/keel/.config/keel-cloud/google-oauth.env` | Client ID, secret, fixed redirect | `keel:keel`, `0600` |
| Same directory, `google-mcp-credentials.json` | Refresh token, account, granted scopes | `keel:keel`, `0600` |
| Same directory, `google-mcp-access-token.json` | Short-lived access token and expiration | `keel:keel`, `0600` |

The VM configuration directory is `0700`. The home lives on persistent worker storage. Ordinary bootstrap replaces the helper but preserves credentials. New workers receive the helper only: deliver client settings separately and explicitly authorize each worker. Do not put client secrets or refresh tokens in cloud-init/startup metadata, Firestore, Git, shell arguments, screenshots or logs. Git ignores `/secrets/`, `client_secret_*.json`, and `google-oauth.env`; ignore rules do not protect files already tracked.

## Create a client

1. Sign into the correct Google account in Cloud Console, then choose project `keel-mapache-tools-asdf` in the top project selector. Switching accounts can lose the selected page/project.
2. Navigate to **Google Auth Platform → Clients → Create client**.
3. Choose **Web application**, give it a recognizable name such as **Keel local VM**, and register **Authorized redirect URI** `http://127.0.0.1:8765/oauth/callback` exactly.
4. Complete Google Auth Platform branding/audience setup if prompted. For an external app in testing, add the connecting account as a test user. Enable the Workspace APIs the MCP server will call in this client project.
5. Download the new credentials and keep them in the ignored host location above, or enter the client ID and secret directly into the private VM settings file.

See [Google's client creation instructions](https://developers.google.com/workspace/guides/create-credentials) and [installed/loopback OAuth guidance](https://developers.google.com/identity/protocols/oauth2/native-app). External apps in Testing can have short-lived refresh grants; consult [Google's token expiration guidance](https://developers.google.com/identity/protocols/oauth2#expiration) when repeated consent is required.

## Configure the worker

Create `/home/keel/.config/keel-cloud/google-oauth.env` with these literal, unquoted lines:

```ini
GOOGLE_OAUTH_CLIENT_ID=your-client-id
GOOGLE_OAUTH_CLIENT_SECRET=your-client-secret
GOOGLE_OAUTH_REDIRECT_URI=http://127.0.0.1:8765/oauth/callback
```

The parser reads this as data, never as a shell script. Do not add `export`, shell substitutions, or quote wrappers. Environment variables with the same names override file settings; storing settings in the file ensures future MCP processes see them too. All three values are required together. Set ownership and permissions after editing:

```sh
sudo chown keel:keel /home/keel/.config/keel-cloud/google-oauth.env
sudo chmod 600 /home/keel/.config/keel-cloud/google-oauth.env
```

Supported fixed redirects are HTTP `127.0.0.1` or `localhost`, with an explicit port of 1024 or higher, a callback path, and no query or fragment. The helper binds that address and submits the exact configured URI to Google. A hosted Mapache callback URL cannot be used for this guest-local listener. Desktop client JSON remains supported at `google-oauth-client.json` when none of the three new settings is supplied.

## Connect and check

Run inside the VM as `keel` (omit `sudo -iu keel` if already logged in as that user):

```sh
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs connect
```

Keep the terminal open. Open the printed URL in Chrome/Chromium **inside the same VM** and approve access with the intended account. The helper tries `BROWSER` or `xdg-open`; an SSH/login shell may lack the graphical-session environment, so manually opening the printed URL is normal. Do not open it on the host: localhost in the redirect would then point to the host. The callback waits five minutes, validates state, and exchanges the code with S256 PKCE. The browser's receipt message is not final success; check the terminal for `connected`.

```sh
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs status
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs refresh
```

`status` reads local state and reports `disconnected`, `connected`, `expired`, or `reconnect_required`, plus account/expiry metadata. It never prints tokens and is not an API connectivity probe. `refresh` reuses an access token with more than 60 seconds remaining; otherwise it requests a replacement. Therefore running `refresh` immediately after consent does not prove Google's refresh grant works. Invalid refresh grants mark the account reconnect-required; run `connect` again.

Default consent requests identity plus read-only Gmail, Calendar, Drive, Docs, Sheets and Slides scopes. It does not grant write tools. `KEEL_GOOGLE_MCP_SCOPES` can supply an explicit space/comma-separated scope list during `connect`; changing scopes requires consent again and corresponding MCP server configuration. Scope consent does not itself enable APIs or install tools.

## Connect an MCP server

Install a compatible Google MCP server separately. Preserve existing Pi/Keel MCP entries when adding a `google-workspace` entry. For the default agent directory, configuration is normally `/home/keel/.pi/agent/mcp.json`; verify any custom agent directory or legacy data-directory configuration used by your Keel installation. This is an example, not an installed server path:

```json
{
  "mcpServers": {
    "google-workspace": {
      "command": "/usr/bin/node",
      "args": ["/usr/local/lib/keel-cloud/google-mcp-token.mjs", "exec", "--", "node", "/actual/path/to/google-workspace-mcp/server.mjs"]
    }
  }
}
```

The wrapper obtains a current token, launches the child with `GOOGLE_MCP_ACCESS_TOKEN`, and supplies `GOOGLE_MCP_TOKEN_SOCKET`. For continuous renewal the server must implement Mapache's protocol: after Google returns 401, POST `/google/token` over that Unix socket, read `accessToken` from the JSON response, and retry the Google request once. Socket renewal forces a token request. Concurrent requests within the wrapper share one renewal; credential mutations across processes serialize through Linux `flock` (bootstrap installs `util-linux`).

The socket lives in a private directory and is removed when the child exits. There is no independently installed token daemon or cron job. An MCP server that only reads its initial environment will still expire; it must support the socket protocol. Server-specific service and scope configuration remains the server's responsibility. Mapache's server, for example, also uses `GOOGLE_MCP_ENABLED_SERVICES` and `GOOGLE_MCP_GRANTED_SCOPES`.

After configuration, restart/reload the MCP integration as required by its host and perform a read-only Google tool call. Then verify renewal after real expiry without restarting the MCP child. Neither check is implied by a successful `status` command.

## Disconnect, revoke, and restart

```sh
# Remove local authorization only:
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs disconnect
# Ask Google to revoke, then remove local authorization on success:
sudo -iu keel node /usr/local/lib/keel-cloud/google-mcp-token.mjs disconnect --revoke
```

Failed revocation retains credentials and reports failure so it can be retried. Google revocation can affect grants associated with the same OAuth project. Disconnect retains the OAuth client settings for later reconnection. Stop/reload running MCP children when disconnecting: they may still hold an already-issued access token in memory. Local deletion alone cannot revoke that token at Google.

After an ordinary worker restart, check `status` and invoke a Google tool. Expired cached access tokens are renewed using the persistent refresh grant. If changing to a different OAuth client, disconnect/revoke using the old settings first, replace settings, then connect again; old refresh tokens belong to the client that issued them.

## Troubleshooting

| Symptom | Check/action |
| --- | --- |
| `redirect_uri_mismatch` | Compare the exact configured URI, including port/path, with the authorized URI on this client in the correct Cloud project. |
| Callback connection refused | Keep `connect` running and open consent in the VM browser. Retry if the five-minute window elapsed. |
| Address already in use | Another connect attempt/process owns the configured port. Finish it before retrying, or register and configure a different port. |
| Consent denied/app unavailable | Check the selected Google account, test-user audience, organization restrictions and requested scopes. |
| API 403 after successful consent | Check API enablement in the client project, granted scopes, account resource access and server configuration. |
| Reconnect required | Run `connect` again; Google can expire/revoke refresh grants. |
| Tools stop after token expiry | Confirm the server uses `GOOGLE_MCP_TOKEN_SOCKET`; changing an environment variable cannot update a running child. |
| No Google tools listed | The token helper does not install/register an MCP server. Check the MCP entry, executable path and enabled-service settings. |
| `sudo` reports no-new-privileges | Local VM fix is PR #13: service override plus local sudoers rule. Reopen terminals after the Keel service restart. GCP service policy is separate; use the administrator SSH path there. |

Aboriginal Armadillo also has an earlier test copy at `/opt/keel-cloud-test/pr12/google-mcp-token.mjs`; use the canonical `/usr/local/lib/keel-cloud/` path above. The isolated test directory `~keel/.config/keel-cloud-pr12-test` is not the live credential directory.
