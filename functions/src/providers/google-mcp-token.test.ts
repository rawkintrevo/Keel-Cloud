import {createServer} from "node:http";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawn, spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {googleMcpTokenScript} from "./google-mcp-token.js";
import {machineStartupScript} from "./machine-startup.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, {recursive: true, force: true});
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "keel-google-mcp-"));
  roots.push(root);
  const script = join(root, "google-mcp-token.mjs");
  writeFileSync(script, googleMcpTokenScript, {mode: 0o755});
  return {root, script};
}

function run(script: string, root: string, args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    env: {...process.env, KEEL_GOOGLE_MCP_CONFIG_DIR: root},
    encoding: "utf8",
  });
}

describe("VM-local Google MCP token helper", () => {
  it("is valid Node syntax and reports an unconnected VM without secrets", () => {
    const {root, script} = fixture();
    expect(spawnSync(process.execPath, ["--check", script]).status).toBe(0);
    const result = run(script, root, ["status"]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({state: "disconnected", account: "", expires_at: null});
    expect(result.stdout).not.toMatch(/access_token|refresh_token/);
    expect(machineStartupScript({keelRelease: "0.128.0"})).toContain("google-mcp-token.mjs");
  });

  it("serializes concurrent refreshes and stores private token state", async () => {
    const {root, script} = fixture();
    writeFileSync(join(root, "google-oauth-client.json"), JSON.stringify({installed: {client_id: "client", client_secret: "secret"}}), {mode: 0o600});
    writeFileSync(join(root, "google-mcp-credentials.json"), JSON.stringify({refresh_token: "refresh", account: "person@example.com"}), {mode: 0o600});
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      let body = "";
      request.on("data", (chunk) => body += chunk);
      request.on("end", () => {
        expect(body).toContain("refresh_token=refresh");
        setTimeout(() => {
          response.writeHead(200, {"content-type": "application/json"});
          response.end(JSON.stringify({access_token: "short-lived", expires_in: 3600}));
        }, 40);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("test server did not bind");
    const env = {
      ...process.env,
      KEEL_GOOGLE_MCP_CONFIG_DIR: root,
      KEEL_GOOGLE_MCP_TOKEN_URL: `http://127.0.0.1:${address.port}/token`,
    };
    const runOne = () => new Promise<{status: number | null; stderr: string}>((resolve) => {
      const child = spawn(process.execPath, [script, "refresh"], {env});
      let stderr = "";
      child.stderr.on("data", (chunk) => stderr += chunk);
      child.on("close", (status) => resolve({status, stderr}));
    });
    const [first, second] = await Promise.all([runOne(), runOne()]);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    expect(first.status, first.stderr).toBe(0);
    expect(second.status, second.stderr).toBe(0);
    expect(requests).toBe(1);
    const access = JSON.parse(readFileSync(join(root, "google-mcp-access-token.json"), "utf8"));
    expect(access.access_token).toBe("short-lived");
  });

  it("rejects an OAuth callback with a mismatched state", async () => {
    const {root, script} = fixture();
    writeFileSync(join(root, "google-oauth-client.json"), JSON.stringify({installed: {client_id: "client"}}), {mode: 0o600});
    const browser = join(root, "browser.sh");
    writeFileSync(browser, `#!/bin/sh
node --input-type=module -e '
const auth = new URL(process.argv[1]);
const callback = new URL(auth.searchParams.get("redirect_uri"));
callback.searchParams.set("state", "wrong-state");
callback.searchParams.set("code", "not-used");
await fetch(callback);
' "$1"
`, {mode: 0o755});
    const result = await new Promise<{status: number | null; stderr: string}>((resolve) => {
      const child = spawn(process.execPath, [script, "connect"], {
        env: {...process.env, KEEL_GOOGLE_MCP_CONFIG_DIR: root, BROWSER: browser},
      });
      let stderr = "";
      child.stderr.on("data", (chunk) => stderr += chunk);
      child.on("close", (status) => resolve({status, stderr}));
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("OAuth callback state did not match");
    expect(existsSync(join(root, "google-mcp-credentials.json"))).toBe(false);
  });
});
