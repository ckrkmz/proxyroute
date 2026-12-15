// x-forwarded-proto / x-forwarded-host decide the session cookie's Secure flag and,
// without BASE_URL, the OIDC origin. Only a trusted proxy hop may set them.
import { describe, expect, it } from "vitest";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseTrustedProxies, stripUntrustedForwarding } = require("../../trusted-proxies.cjs");

const forwarded = () => ({
  host: "gateway.example",
  forwarded: "for=198.51.100.7;proto=https;host=evil.example",
  "x-forwarded-proto": "https",
  "x-forwarded-host": "evil.example",
  "x-forwarded-port": "443",
  "user-agent": "test",
});

describe("stripUntrustedForwarding", () => {
  const trusted = parseTrustedProxies("10.0.0.0/8");

  it("removes forwarding headers sent by an untrusted peer", () => {
    const headers = forwarded();
    stripUntrustedForwarding(headers, "203.0.113.5", trusted);
    expect(headers).toEqual({ host: "gateway.example", "user-agent": "test" });
  });

  it("removes them when the peer address is unknown", () => {
    const headers = forwarded();
    stripUntrustedForwarding(headers, "", trusted);
    expect(headers["x-forwarded-proto"]).toBeUndefined();
    expect(headers["x-forwarded-host"]).toBeUndefined();
  });

  it.each(["127.0.0.1", "::1", "::ffff:127.0.0.1", "10.1.2.3"])("keeps them from trusted peer %s", (peer) => {
    const headers = forwarded();
    stripUntrustedForwarding(headers, peer, trusted);
    expect(headers).toEqual(forwarded());
  });
});

describe("custom-server wrapper", () => {
  it("strips forwarding headers through the shared helper", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(new URL("../../custom-server.js", import.meta.url), "utf8");
    expect(source).toMatch(/stripUntrustedForwarding\(req\.headers, socketIp, getTrustedProxies\(\)\)/);
  });
});
