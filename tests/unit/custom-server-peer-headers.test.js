// custom-server.js is the only thing that makes x-pr-real-ip trustworthy. Boot a real
// HTTP server through it and confirm a client cannot smuggle its own peer headers in.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createRequire } from "node:module";
import http from "node:http";
import { redactLogValue } from "@/lib/observability/logPrivacy.js";

const require = createRequire(import.meta.url);
const { validatePublicHost, publicPolicyError, ingressDecision } = require("../../public-ingress.cjs");

describe("public API boundaries", () => {
  const host = "api.example.com";
  const env = { JWT_SECRET: "x".repeat(40) };
  it("requires a single local proxy, TLS verification and an exact hostname", () => {
    for (const [name, bind, extra] of [
      [host, "0.0.0.0", {}], ["*.example.com", "127.0.0.1", {}],
      [host, "127.0.0.1", { TRUSTED_PROXIES: "192.0.2.1" }],
      [host, "127.0.0.1", { NODE_TLS_REJECT_UNAUTHORIZED: "0" }],
      [host, "127.0.0.1", { JWT_SECRET: "" }],
    ]) expect(() => validatePublicHost(name, bind, { ...env, ...extra })).toThrow();
  });
  it("does not rely on a host header as proof of local access", () => {
    const req = { socket: { remoteAddress: "192.0.2.1" }, headers: { host: "localhost" }, method: "GET", url: "/dashboard" };
    expect(ingressDecision(host, req, false)).toBe(403);
    req.socket.remoteAddress = "127.0.0.1";
    expect(ingressDecision(host, req, true)).toBe(403);
    expect(ingressDecision(host, req, false)).toBe(0);
  });
  it("refuses unsafe stored settings even when only one requirement is missing", () => {
    const safe = { requireLogin: true, requireApiKey: true };
    expect(publicPolicyError(safe)).toBeNull();
    for (const patch of [{ requireLogin: false }, { requireApiKey: false }, { requireLogin: "true" },
      { tunnelEnabled: true }, { tailscaleEnabled: true }, { mitmEnabled: true },
      { debugBodyLoggingUntil: new Date(Date.now() + 60_000).toISOString() }]) {
      expect(publicPolicyError({ ...safe, ...patch })).toBeTruthy();
    }
  });
});

let server;
let baseUrl;
let seenHeaders;

beforeAll(async () => {
  require("../../custom-server.js");
  server = http.createServer((req, res) => {
    seenHeaders = req.headers;
    res.end("ok");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

async function get(headers = {}) {
  await fetch(baseUrl, { headers });
  return seenHeaders;
}

describe("custom-server peer header sanitizing", () => {
  it("generates a peer trust token at boot", () => {
    expect(process.env.PROXYROUTE_PEER_TOKEN).toMatch(/^[0-9a-f]{48}$/);
  });

  it("replaces a client-supplied x-pr-real-ip with the socket address", async () => {
    const headers = await get({ "x-pr-real-ip": "203.0.113.55" });

    expect(headers["x-pr-real-ip"]).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
  });

  it("stamps the trust token so downstream can tell the wrapper ran", async () => {
    const headers = await get();

    expect(headers["x-pr-peer-token"]).toBe(process.env.PROXYROUTE_PEER_TOKEN);
  });

  it("drops a client-supplied peer trust token", async () => {
    const headers = await get({ "x-pr-peer-token": "forged-token" });

    expect(headers["x-pr-peer-token"]).toBe(process.env.PROXYROUTE_PEER_TOKEN);
    expect(headers["x-pr-peer-token"]).not.toBe("forged-token");
  });

  it("drops a client-supplied x-pr-via-proxy marker", async () => {
    const headers = await get({ "x-pr-via-proxy": "1" });

    expect(headers["x-pr-via-proxy"]).toBeUndefined();
  });

  it("marks via-proxy and adopts the forwarded IP for a loopback proxy hop", async () => {
    const headers = await get({
      "x-forwarded-for": "203.0.113.9, 10.0.0.1",
      "x-pr-socket-ip": "203.0.113.9",
      "x-real-ip": "198.51.100.10",
    });

    expect(headers["x-pr-via-proxy"]).toBe("1");
    expect(headers["x-pr-real-ip"]).toBe("10.0.0.1");
    expect(headers["x-pr-socket-ip"]).toMatch(/^(::ffff:)?127\.0\.0\.1$/);
    expect(headers["x-forwarded-for"]).toBeUndefined();
  });

  it("uses X-Real-IP alone for a loopback proxy and strips the raw header", async () => {
    const headers = await get({ "x-real-ip": "2001:0db8::10" });

    expect(headers["x-pr-via-proxy"]).toBe("1");
    expect(headers["x-pr-real-ip"]).toBe("2001:db8::10");
    expect(headers["x-real-ip"]).toBeUndefined();
  });

  it("does not stamp a client IP when the proxy supplies a malformed X-Real-IP", async () => {
    const headers = await get({ "x-real-ip": "not-an-ip" });

    expect(headers["x-pr-via-proxy"]).toBe("1");
    expect(headers["x-pr-real-ip"]).toBeUndefined();
  });

  // chat.js snapshots every client header into the request detail. Anything that grants
  // access must not survive into a record the dashboard renders and cloud sync uploads.
  it("keeps the peer token out of persisted request details", () => {
    const sanitized = redactLogValue({
      "x-pr-peer-token": "secret",
      "x-pr-cli-token": "secret",
      "authorization": "Bearer sk-x",
      "x-pr-real-ip": "127.0.0.1",
    });

    expect(sanitized["x-pr-peer-token"]).toBe("[REDACTED]");
    expect(sanitized["x-pr-cli-token"]).toBe("[REDACTED]");
    expect(sanitized["authorization"]).toBe("[REDACTED]");
    expect(sanitized["x-pr-real-ip"]).toBe("127.0.0.1");
  });
});
