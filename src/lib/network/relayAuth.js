import { createHmac, randomBytes } from "node:crypto";

import { maskUrlUserinfo, publicScalars } from "../secretMasking.js";

export const RELAY_POOL_TYPES = new Set(["vercel", "cloudflare", "deno", "netlify"]);

const MAX_RELAY_SKEW_MS = 5 * 60 * 1000;
const RELAY_HEADERS = ["x-relay-target", "x-relay-path", "x-relay-timestamp", "x-relay-signature"];

export function createRelaySecret() {
  return randomBytes(32).toString("hex");
}

export function toProxyPoolResponse(pool) {
  if (!pool) return pool;
  const result = publicScalars(pool, ["id", "name", "proxyUrl", "type", "isActive", "noProxy",
    "strictProxy", "testStatus", "lastTestedAt", "createdAt", "updatedAt", "boundConnectionCount"]);
  return {
    ...result,
    proxyUrl: maskUrlUserinfo(result.proxyUrl),
    needsRedeploy: RELAY_POOL_TYPES.has(pool.type) && !pool.relaySecret,
  };
}

export function buildRelayHeaders(url, method = "GET", secret, headers, now = Date.now()) {
  const target = new URL(url);
  if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) {
    throw new Error("Relay target must be an HTTP(S) URL without credentials");
  }
  const result = new Headers(headers ?? undefined);
  for (const name of RELAY_HEADERS) result.delete(name);
  const path = target.pathname + target.search;
  result.set("x-relay-target", target.origin);
  result.set("x-relay-path", path);
  if (secret != null && secret !== "") {
    if (!/^[a-f0-9]{64}$/.test(secret)) throw new Error("Invalid relay credential");
    const timestamp = String(now);
    const signedMethod = new Request(target, { method }).method;
    const payload = JSON.stringify([signedMethod, target.origin, path, timestamp]);
    result.set("x-relay-timestamp", timestamp);
    result.set("x-relay-signature", createHmac("sha256", secret).update(payload).digest("hex"));
  }
  return result;
}

// Shared source for the deployed edge and Lambda runtimes.
export function buildRelayAuthSource(secret) {
  return `
const relaySecret = ${JSON.stringify(secret ?? "")};
const relayControlHeaders = ${JSON.stringify([...RELAY_HEADERS, "host"])};

async function resolveRelayTarget(method, headers) {
  const target = headers.get("x-relay-target");
  const relayPath = headers.get("x-relay-path") || "/";
  const timestamp = headers.get("x-relay-timestamp") || "";
  const signature = headers.get("x-relay-signature") || "";
  let origin;
  try { origin = new URL(target); } catch { return { status: 400 }; }
  if (!["http:", "https:"].includes(origin.protocol) || origin.origin !== target || !relayPath.startsWith("/")) {
    return { status: 400 };
  }
  if (!relaySecret || !/^\\d{1,16}$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > ${MAX_RELAY_SKEW_MS}
      || !/^[a-f0-9]{64}$/.test(signature)) {
    return { status: 401 };
  }
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(relaySecret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  const payload = encoder.encode(JSON.stringify([method, target, relayPath, timestamp]));
  const digest = Uint8Array.from(signature.match(/../g), (pair) => parseInt(pair, 16));
  if (!await crypto.subtle.verify("HMAC", key, digest, payload)) return { status: 401 };
  return { url: target + relayPath };
}
`;
}
