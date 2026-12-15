/**
 * Security invariants of the server-assisted MiMo login proxy
 * (src/lib/mimoLoginSession.js):
 *  - credentials bound to proxyroute's own origin are never forwarded upstream
 *  - upstream Set-Cookie is never replayed onto the app's own cookie jar
 */
import { afterEach, describe, it, expect, vi } from "vitest";
import { __test__, attachSessionCookie, beginSession, clearSessionCookie } from "../../src/lib/mimoLoginSession.js";

const { STRIP_UPSTREAM_HEADERS, buildBrowserResponse } = __test__;

describe("mimo login proxy security", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["http", {}, "false", false],
    ["https", {}, "false", true],
    ["http", { "x-forwarded-proto": "https" }, "false", true],
    ["http", {}, "true", true],
  ])("uses the dashboard Secure policy when setting and clearing cookies (%s, %j, forced=%s)", (scheme, headers, forceSecure, expected) => {
    vi.stubEnv("AUTH_COOKIE_SECURE", forceSecure);
    const request = new Request(`${scheme}://router.example.test`, { headers });
    const issued = attachSessionCookie(new Response(), beginSession("cn"), request).headers.get("set-cookie");
    const cleared = clearSessionCookie(new Response(), request).headers.get("set-cookie");
    for (const cookie of [issued, cleared]) {
      expect(cookie).toMatch(/HttpOnly; SameSite=Lax/);
      expect(cookie.includes("; Secure")).toBe(expected);
    }
    expect(cleared).toMatch(/Max-Age=0/);
  });
  it("strips auth credentials and session cookies before forwarding upstream", () => {
    for (const h of ["authorization", "proxy-authorization", "cookie", "host"]) {
      expect(STRIP_UPSTREAM_HEADERS.has(h)).toBe(true);
    }
  });

  it("does not replay upstream Set-Cookie onto the app origin", async () => {
    const upstream = new Response("ok", {
      status: 200,
      headers: {
        "content-type": "text/html",
        "set-cookie": "userId=123; Path=/", // plain object header: visible via getSetCookie
      },
    });
    const out = await buildBrowserResponse({ jar: new Map() }, upstream, "http://localhost:20128", "/pass/");
    expect(out.headers.getSetCookie()).toEqual([]);
  });

  it("keeps ordinary response headers intact", async () => {
    const upstream = new Response("<html></html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    });
    const out = await buildBrowserResponse({ jar: new Map() }, upstream, "http://localhost:20128", "/fe/");
    expect(out.status).toBe(200);
    expect(out.headers.get("content-type")).toBe("text/html");
  });
});
