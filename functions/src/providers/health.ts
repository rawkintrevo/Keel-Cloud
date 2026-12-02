import {promises as dns} from "node:dns";
import {request as httpsRequest} from "node:https";
import {isIP} from "node:net";
import type {OwnedHubResource} from "@keel-cloud/contracts";

export async function verifyHubHealth(resource: OwnedHubResource): Promise<{ready: boolean; registrationClosed?: boolean; message: string}> {
  if (resource.provider === "mock" || resource.canonicalUrl.startsWith("mock://")) {
    return {ready: true, registrationClosed: true, message: "Mock Hub health verified."};
  }
  const parsed = new URL(resource.canonicalUrl);
  if (parsed.protocol !== "https:") return {ready: false, message: "Hub readiness requires HTTPS."};
  if (parsed.pathname !== "/" || parsed.search || parsed.hash || parsed.username || parsed.password) return {ready: false, message: "Hub URL must be an HTTPS origin without a path or credentials."};
  if (isIP(parsed.hostname) || !resource.staticIp) return {ready: false, message: "Hub HTTPS readiness requires a verified DNS hostname and assigned static IP."};
  let addresses: string[];
  try {
    addresses = await dns.resolve4(parsed.hostname);
  } catch {
    return {ready: false, message: "The Hub hostname does not resolve yet."};
  }
  if (addresses.length !== 1 || addresses[0] !== resource.staticIp || addresses.some(isPrivateIpv4)) return {ready: false, message: "The Hub hostname does not resolve exclusively to its assigned public IP."};
  try {
    const response = await requestPinnedHealth(parsed.hostname, resource.staticIp);
    if (response.statusCode !== 200) return {ready: false, message: `Hub health returned HTTP ${response.statusCode ?? 0}.`};
    const body = JSON.parse(response.body) as {service?: unknown; status?: unknown; allowRegistration?: unknown};
    if (body.service !== "pi-device-hub" || body.status !== "ok") {
      return {ready: false, message: "Hub health response did not match the pinned Keel release."};
    }
    if (typeof body.allowRegistration !== "boolean") {
      return {ready: false, message: "Hub health did not expose the registration state required for protected setup verification."};
    }
    return {ready: true, registrationClosed: body.allowRegistration === false, message: body.allowRegistration === false ? "Keel Hub health and closed registration verified." : "Keel Hub health verified; registration remains open for protected setup."};
  } catch {
    return {ready: false, message: "The Hub health check could not connect over HTTPS."};
  }
}

function requestPinnedHealth(hostname: string, address: string): Promise<{statusCode?: number; body: string}> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest({
      hostname: address,
      port: 443,
      path: "/health",
      method: "GET",
      servername: hostname,
      headers: {host: hostname},
      timeout: 5_000,
      lookup: (_host, _options, callback) => callback(null, address, 4),
    }, (response) => {
      const chunks: Buffer[] = [];
      let length = 0;
      response.on("data", (chunk: Buffer) => {
        length += chunk.length;
        if (length <= 64 * 1024) chunks.push(chunk);
      });
      response.on("end", () => {
        if (length > 64 * 1024) reject(new Error("Hub health response is too large."));
        else resolve({statusCode: response.statusCode, body: Buffer.concat(chunks).toString("utf8")});
      });
    });
    request.on("timeout", () => request.destroy(new Error("Hub health request timed out.")));
    request.on("error", reject);
    request.end();
  });
}

function isPrivateIpv4(address: string): boolean {
  const octets = address.split(".").map(Number);
  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) return true;
  const [a, b] = octets;
  return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224;
}
