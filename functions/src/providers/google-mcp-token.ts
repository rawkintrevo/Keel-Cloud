/**
 * A small VM-local Google OAuth helper. It is embedded in the worker startup
 * script so a fresh VM has the command without a second runtime service.
 *
 * The helper deliberately owns only the token lifecycle. The MCP server
 * remains a separate command and is launched through `exec`, receiving a
 * short-lived access token in its environment.
 */
export const googleMcpTokenScript = String.raw`#!/usr/bin/env node
import {createHash, randomBytes, randomUUID} from "node:crypto";
import {createServer} from "node:http";
import {execFile, spawn} from "node:child_process";
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";

const ROOT = process.env.KEEL_GOOGLE_MCP_CONFIG_DIR || join(homedir(), ".config", "keel-cloud");
const CLIENT_FILE = process.env.KEEL_GOOGLE_MCP_CLIENT_FILE || join(ROOT, "google-oauth-client.json");
const CREDENTIAL_FILE = process.env.KEEL_GOOGLE_MCP_CREDENTIAL_FILE || join(ROOT, "google-mcp-credentials.json");
const ACCESS_FILE = process.env.KEEL_GOOGLE_MCP_ACCESS_FILE || join(ROOT, "google-mcp-access-token.json");
const LOCK_DIR = CREDENTIAL_FILE + ".lock";
const AUTHORIZATION_URL = process.env.KEEL_GOOGLE_MCP_AUTHORIZATION_URL || "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = process.env.KEEL_GOOGLE_MCP_TOKEN_URL || "https://oauth2.googleapis.com/token";
const REVOCATION_URL = process.env.KEEL_GOOGLE_MCP_REVOCATION_URL || "https://oauth2.googleapis.com/revoke";
const USERINFO_URL = process.env.KEEL_GOOGLE_MCP_USERINFO_URL || "https://openidconnect.googleapis.com/v1/userinfo";
const DEFAULT_SCOPES = [
  "openid",
  "email",
  "profile",
  "https://www.googleapis.com/auth/calendar.calendarlist.readonly",
  "https://www.googleapis.com/auth/calendar.events.freebusy",
  "https://www.googleapis.com/auth/calendar.events.readonly",
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/drive.readonly",
  "https://www.googleapis.com/auth/documents.readonly",
  "https://www.googleapis.com/auth/spreadsheets.readonly",
  "https://www.googleapis.com/auth/presentations.readonly",
];
const REFRESH_MARGIN_MS = 60_000;

function fail(message, code = 1) {
  console.error(message);
  process.exitCode = code;
}

function ensurePrivateDirectory() {
  mkdirSync(ROOT, {recursive: true, mode: 0o700});
  chmodSync(ROOT, 0o700);
}

function readJson(path, label) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new Error(label + " is missing or invalid.");
  }
}

function writePrivateJson(path, value) {
  ensurePrivateDirectory();
  const temporary = path + ".tmp-" + process.pid + "-" + randomUUID();
  writeFileSync(temporary, JSON.stringify(value, null, 2) + "\n", {mode: 0o600, flag: "wx"});
  chmodSync(temporary, 0o600);
  renameSync(temporary, path);
  chmodSync(path, 0o600);
}

function clientConfig() {
  const settingsFile = join(ROOT, "google-oauth.env");
  const settings = {};
  if (existsSync(settingsFile)) {
    chmodSync(settingsFile, 0o600);
    for (const line of readFileSync(settingsFile, "utf8").split(/\r?\n/)) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      const match = line.match(/^(GOOGLE_OAUTH_CLIENT_ID|GOOGLE_OAUTH_CLIENT_SECRET|GOOGLE_OAUTH_REDIRECT_URI)=(.*)$/);
      if (!match) throw new Error("Invalid google-oauth.env setting; use KEY=value lines.");
      settings[match[1]] = match[2].trim();
    }
  }
  for (const key of ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_REDIRECT_URI"]) {
    if (process.env[key] !== undefined) settings[key] = process.env[key];
  }
  if (Object.keys(settings).length) {
    const clientId = String(settings.GOOGLE_OAUTH_CLIENT_ID || "").trim();
    const clientSecret = String(settings.GOOGLE_OAUTH_CLIENT_SECRET || "").trim();
    const redirectUri = String(settings.GOOGLE_OAUTH_REDIRECT_URI || "").trim();
    if (!clientId || !clientSecret || !redirectUri) throw new Error("Configure GOOGLE_OAUTH_CLIENT_ID, GOOGLE_OAUTH_CLIENT_SECRET and GOOGLE_OAUTH_REDIRECT_URI.");
    let redirect;
    try { redirect = new URL(redirectUri); } catch { throw new Error("Invalid Google OAuth redirect URI."); }
    if (redirect.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(redirect.hostname) || !redirect.port || Number(redirect.port) < 1024 || redirect.username || redirect.password || redirect.search || redirect.hash) {
      throw new Error("Use a guest-local redirect such as http://127.0.0.1:8765/oauth/callback (port 1024 or higher).");
    }
    return {clientId, clientSecret, redirectUri, redirect};
  }
  // Retain support for previously installed Desktop client files.
  const raw = readJson(CLIENT_FILE, "Google OAuth client configuration");
  chmodSync(CLIENT_FILE, 0o600);
  if (!raw.installed) throw new Error("Use a Google Desktop OAuth client JSON (installed client).");
  const configured = raw.installed;
  const clientId = String(configured.client_id || "").trim();
  const clientSecret = String(configured.client_secret || "").trim();
  if (!clientId) throw new Error("Google OAuth client configuration has no client_id.");
  return {clientId, clientSecret};
}

function scopes() {
  const raw = process.env.KEEL_GOOGLE_MCP_SCOPES;
  if (!raw) return DEFAULT_SCOPES;
  const result = raw.split(/[ ,]+/).map((value) => value.trim()).filter(Boolean);
  if (!result.length) throw new Error("KEEL_GOOGLE_MCP_SCOPES must contain at least one scope.");
  return [...new Set(result)];
}

function credentials() {
  if (!existsSync(CREDENTIAL_FILE)) return null;
  chmodSync(CREDENTIAL_FILE, 0o600);
  const value = readJson(CREDENTIAL_FILE, "Google MCP credentials");
  if (!value.refresh_token) throw new Error("Google MCP credentials have no refresh token; reconnect is required.");
  return value;
}

function validAccessToken(value) {
  return value && typeof value.access_token === "string" && value.access_token &&
    Number.isFinite(value.expires_at) && value.expires_at > Date.now() + REFRESH_MARGIN_MS;
}

function accessToken() {
  if (!existsSync(ACCESS_FILE)) return null;
  chmodSync(ACCESS_FILE, 0o600);
  const value = readJson(ACCESS_FILE, "Google MCP access-token state");
  return validAccessToken(value) ? value : null;
}

async function acquireLock() {
  ensurePrivateDirectory();
  // Kernel lock releases on process death; never unlink a lock another process uses.
  return new Promise((resolve, reject) => {
    const child = spawn("flock", ["-w", "30", LOCK_DIR + ".file", "sh", "-c", "echo ready; cat >/dev/null"], {stdio: ["pipe", "pipe", "ignore"]});
    child.once("error", () => reject(new Error("Cannot acquire Google credential lock.")));
    child.once("exit", () => reject(new Error("Timed out waiting for Google credential lock.")));
    child.stdout.once("data", () => resolve(() => new Promise((done) => {
      child.once("exit", done);
      child.stdin.end();
    })));
  });
}

async function tokenRequest(body) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {"content-type": "application/x-www-form-urlencoded", accept: "application/json"},
    body: new URLSearchParams(body),
    signal: AbortSignal.timeout(15000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = String(result.error || "token_request_failed");
    if (error === "invalid_grant") throw new Error("Google refresh credentials were revoked; run connect again.");
    throw new Error("Google token request failed; check the OAuth client and retry.");
  }
  return result;
}

async function refresh(force = false) {
  const release = await acquireLock();
  try {
    const current = credentials();
    if (!current || current.status === "reconnect_required") throw new Error("Google is not connected; run connect first.");
    const afterWait = accessToken();
    if (afterWait && !force) return {...afterWait, reused: true};
    const client = clientConfig();
    let result;
    try {
      result = await tokenRequest({client_id: client.clientId, ...(client.clientSecret ? {client_secret: client.clientSecret} : {}), refresh_token: current.refresh_token, grant_type: "refresh_token"});
    } catch (error) {
      if (error instanceof Error && error.message.includes("revoked")) {
        rmSync(ACCESS_FILE, {force: true});
        writePrivateJson(CREDENTIAL_FILE, {...current, status: "reconnect_required"});
      }
      throw error;
    }
    const value = {
      access_token: String(result.access_token || ""),
      expires_at: Date.now() + Number(result.expires_in || 0) * 1000,
      scope: String(result.scope || current.scope || ""),
      account: String(current.account || ""),
    };
    if (!value.access_token || !Number.isFinite(value.expires_at) || value.expires_at <= Date.now()) throw new Error("Google token response was incomplete.");
    writePrivateJson(ACCESS_FILE, value);
    return {...value, reused: false};
  } finally {
    await release();
  }
}

function callbackUrl(server) {
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("OAuth callback listener did not bind to a TCP port.");
  return "http://127.0.0.1:" + address.port + "/oauth/callback";
}

function launchBrowser(url) {
  const command = process.env.BROWSER || (process.platform === "darwin" ? "open" : "xdg-open");
  if (!command) return;
  execFile(command, [url], () => {});
}

function codeChallenge(verifier) {
  return createHash("sha256").update(verifier).digest("base64url");
}

async function connect() {
  ensurePrivateDirectory();
  const client = clientConfig();
  const state = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(client.redirect ? Number(client.redirect.port) : 0, client.redirect?.hostname || "127.0.0.1", resolve);
  });
  const redirectUri = client.redirectUri || callbackUrl(server);
  const callbackPath = new URL(redirectUri).pathname;
  const url = new URL(AUTHORIZATION_URL);
  url.searchParams.set("client_id", client.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("access_type", "offline");
  url.searchParams.set("prompt", "consent select_account");
  url.searchParams.set("include_granted_scopes", "true");
  url.searchParams.set("scope", scopes().join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge(verifier));
  url.searchParams.set("code_challenge_method", "S256");
  console.error("Open this URL in Chrome inside the VM to connect Google:");
  console.error(url.toString());
  // Register the callback listener before a fast test/browser launcher can connect.
  setImmediate(() => launchBrowser(url.toString()));
  const query = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      server.closeAllConnections();
      server.close();
      reject(new Error("Timed out waiting for the Google OAuth callback."));
    }, 5 * 60_000);
    server.on("request", (request, response) => {
      const parsed = new URL(request.url || "/", redirectUri);
      if (parsed.pathname !== callbackPath || request.method !== "GET") { response.writeHead(404); response.end(); return; }
      try {
        if (parsed.searchParams.get("state") !== state) throw new Error("OAuth callback state did not match.");
        if (parsed.searchParams.get("error")) throw new Error("Google authorization was not completed.");
        const code = parsed.searchParams.get("code");
        if (!code) throw new Error("Google callback did not contain an authorization code.");
        response.writeHead(200, {"content-type": "text/plain; charset=utf-8"});
        response.end("Authorization received. Check the terminal for the connection result.\n");
        clearTimeout(timer); resolve({code});
      } catch (error) {
        response.writeHead(400, {"content-type": "text/plain; charset=utf-8"});
        response.end("Google authorization failed. Return to the terminal.\n");
        clearTimeout(timer); reject(error);
      } finally {
        server.closeIdleConnections?.();
        server.close();
      }
    });
  });
  const result = await tokenRequest({client_id: client.clientId, ...(client.clientSecret ? {client_secret: client.clientSecret} : {}), code: query.code, code_verifier: verifier, redirect_uri: redirectUri, grant_type: "authorization_code"});
  if (!result.refresh_token) throw new Error("Google did not return a refresh token; run connect again with consent.");
  let account = "";
  if (result.access_token) {
    const identity = await fetch(USERINFO_URL, {headers: {authorization: "Bearer " + result.access_token}}).then((response) => response.ok ? response.json() : {}).catch(() => ({}));
    account = String(identity.email || "");
  }
  writePrivateJson(CREDENTIAL_FILE, {refresh_token: result.refresh_token, account, scope: String(result.scope || scopes().join(" ")), connected_at: new Date().toISOString()});
  writePrivateJson(ACCESS_FILE, {access_token: String(result.access_token || ""), expires_at: Date.now() + Number(result.expires_in || 0) * 1000, scope: String(result.scope || scopes().join(" ")), account});
  console.log(JSON.stringify({state: "connected", account}));
}

async function disconnect() {
  const current = credentials();
  if (current?.refresh_token && process.argv.includes("--revoke")) {
    const result = await fetch(REVOCATION_URL, {method: "POST", headers: {"content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({token: current.refresh_token}), signal: AbortSignal.timeout(15000)});
    if (!result.ok) throw new Error("Google revocation failed. Local credentials retained so you can retry; disconnect without --revoke removes them locally.");
  }
  rmSync(CREDENTIAL_FILE, {force: true});
  rmSync(ACCESS_FILE, {force: true});
  console.log(JSON.stringify({state: "disconnected"}));
}

async function execMcp() {
  const separator = process.argv.indexOf("--");
  const command = separator >= 0 ? process.argv[separator + 1] : "";
  const args = separator >= 0 ? process.argv.slice(separator + 2) : [];
  if (!command) throw new Error("Usage: google-mcp-token.mjs exec -- <mcp-command> [args...]");
  const token = await refresh();
  const directory = mkdtempSync(join(ROOT, "mcp-"));
  chmodSync(directory, 0o700);
  const socket = join(directory, "token.sock");
  // Mapache's Google MCP client already requests POST /google/token on 401.
  // The socket exists only while this MCP child runs; no separate daemon.
  let renewal;
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url !== "/google/token") { response.writeHead(404); response.end(); return; }
    try {
      if (!renewal) renewal = refresh(true).finally(() => { renewal = null; });
      const fresh = await renewal;
      response.writeHead(200, {"content-type": "application/json"});
      response.end(JSON.stringify({accessToken: fresh.access_token}));
    } catch {
      response.writeHead(401, {"content-type": "application/json"});
      response.end(JSON.stringify({error: "google_connection_reconnect_required"}));
    }
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(socket, resolve); });
  chmodSync(socket, 0o600);
  const child = spawn(command, args, {stdio: "inherit", env: {...process.env, GOOGLE_MCP_ACCESS_TOKEN: token.access_token, GOOGLE_MCP_TOKEN_SOCKET: socket, GOOGLE_MCP_ACCOUNT_EMAIL: token.account || ""}});
  const cleanup = () => { server.closeAllConnections(); server.close(() => rmSync(directory, {recursive: true, force: true})); };
  child.once("error", () => { cleanup(); fail("Cannot launch the configured MCP command."); });
  child.once("exit", (code, signal) => { cleanup(); process.exitCode = signal ? 1 : (code ?? 1); });
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => child.kill(signal));
}

async function main() {
  ensurePrivateDirectory();
  const command = process.argv[2] || "status";
  if (command === "connect" || command === "disconnect") {
    const release = await acquireLock();
    try { return await (command === "connect" ? connect() : disconnect()); }
    finally { await release(); }
  }
  if (command === "refresh") { const token = await refresh(); console.log(JSON.stringify({state: "connected", account: token.account || "", expires_at: token.expires_at})); return; }
  if (command === "status") {
    const current = credentials();
    const token = accessToken();
    console.log(JSON.stringify({state: current?.status === "reconnect_required" ? "reconnect_required" : (current ? (token ? "connected" : "expired") : "disconnected"), account: current?.account || "", expires_at: token?.expires_at || null}));
    return;
  }
  if (command === "disconnect") return disconnect();
  if (command === "exec") return execMcp();
  throw new Error("Usage: google-mcp-token.mjs connect|refresh|status|disconnect [--revoke]|exec -- <command> [args...]");
}

main().catch((error) => fail(error instanceof Error ? error.message : "Google MCP token operation failed."));
`;

export function machineGoogleMcpTokenScript(): string {
  return `cat >/usr/local/lib/keel-cloud/google-mcp-token.mjs <<'KEEL_GOOGLE_MCP_TOKEN'
${googleMcpTokenScript}KEEL_GOOGLE_MCP_TOKEN
chmod 0755 /usr/local/lib/keel-cloud/google-mcp-token.mjs
`;
}
