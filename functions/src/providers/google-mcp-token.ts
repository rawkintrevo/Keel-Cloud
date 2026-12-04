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
import {chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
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
  const raw = readJson(CLIENT_FILE, "Google OAuth client configuration");
  chmodSync(CLIENT_FILE, 0o600);
  const configured = raw.installed || raw.web || raw;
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

function acquireLock() {
  ensurePrivateDirectory();
  for (let attempt = 0; attempt < 300; attempt += 1) {
    try {
      mkdirSync(LOCK_DIR, {mode: 0o700});
      writeFileSync(join(LOCK_DIR, "pid"), String(process.pid) + "\n", {mode: 0o600, flag: "wx"});
      let released = false;
      return () => {
        if (released) return;
        released = true;
        rmSync(LOCK_DIR, {recursive: true, force: true});
      };
    } catch (error) {
      const pidFile = join(LOCK_DIR, "pid");
      try {
        const owner = Number.parseInt(readFileSync(pidFile, "utf8"), 10);
        if (Number.isInteger(owner) && owner > 1) {
          try { process.kill(owner, 0); } catch { rmSync(LOCK_DIR, {recursive: true, force: true}); continue; }
        }
      } catch { rmSync(LOCK_DIR, {recursive: true, force: true}); continue; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
  throw new Error("Timed out waiting for another Google MCP token refresh.");
}

async function tokenRequest(body) {
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {"content-type": "application/x-www-form-urlencoded", accept: "application/json"},
    body: new URLSearchParams(body),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = String(result.error || "token_request_failed");
    if (error === "invalid_grant") throw new Error("Google refresh credentials were revoked; run connect again.");
    throw new Error("Google token request failed (" + error + ").");
  }
  return result;
}

async function refresh() {
  const cached = accessToken();
  if (cached) return {...cached, reused: true};
  const release = acquireLock();
  try {
    const afterWait = accessToken();
    if (afterWait) return {...afterWait, reused: true};
    const current = credentials();
    if (!current) throw new Error("Google is not connected; run connect first.");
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
    release();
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
    server.listen(0, "127.0.0.1", resolve);
  });
  const redirectUri = callbackUrl(server);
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
    const timer = setTimeout(() => reject(new Error("Timed out waiting for the Google OAuth callback.")), 5 * 60_000);
    server.on("request", (request, response) => {
      try {
        const parsed = new URL(request.url || "/", redirectUri);
        if (parsed.pathname !== "/oauth/callback") { response.writeHead(404); response.end(); return; }
        if (parsed.searchParams.get("state") !== state) throw new Error("OAuth callback state did not match.");
        if (parsed.searchParams.get("error")) throw new Error("Google authorization was not completed.");
        const code = parsed.searchParams.get("code");
        if (!code) throw new Error("Google callback did not contain an authorization code.");
        response.writeHead(200, {"content-type": "text/plain; charset=utf-8"});
        response.end("Google is connected. You can close this tab.\n");
        clearTimeout(timer); resolve({code});
      } catch (error) {
        response.writeHead(400, {"content-type": "text/plain; charset=utf-8"});
        response.end("Google authorization failed. Return to the terminal.\n");
        clearTimeout(timer); reject(error);
      } finally {
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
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
    await fetch(REVOCATION_URL, {method: "POST", headers: {"content-type": "application/x-www-form-urlencoded"}, body: new URLSearchParams({token: current.refresh_token})}).catch(() => {});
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
  const child = spawn(command, args, {stdio: "inherit", env: {...process.env, GOOGLE_MCP_ACCESS_TOKEN: token.access_token, GOOGLE_MCP_ACCOUNT_EMAIL: token.account || ""}});
  child.on("exit", (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
}

async function main() {
  ensurePrivateDirectory();
  const command = process.argv[2] || "status";
  if (command === "connect") return connect();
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
