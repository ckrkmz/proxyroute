import { afterEach, describe, expect, it, vi } from "vitest";
import proxies from "../../trusted-proxies.cjs";

const { isLoopbackIp, normalizeIp, parseTrustedProxies, resolveClientIp } = proxies;

describe("proxy evidence", () => {
  afterEach(() => { delete globalThis.__prProxyEvidence; vi.restoreAllMocks(); });

  it("names only private addresses, logs each peer once and ignores trusted peers", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const trusted = parseTrustedProxies("10.0.0.5");
    proxies.observePeer("10.0.0.5", true, trusted, 1);
    proxies.observePeer("127.0.0.1", true, trusted, 1);
    proxies.observePeer("10.0.0.6", false, trusted, 1);
    expect(proxies.proxyEvidence()).toMatchObject({ logged: {} });
    expect(proxies.proxyEvidence().direct ?? proxies.proxyEvidence().untrusted).toBeUndefined();
    for (let i = 0; i < 3; i++) proxies.observePeer("::ffff:10.0.0.6", true, trusted, 2);
    expect(proxies.proxyEvidence().untrusted).toEqual({ at: 2, ip: "10.0.0.6" });
    expect(warn).toHaveBeenCalledTimes(1);
    proxies.observePeer("203.0.113.9", true, trusted, 3);
    expect(proxies.proxyEvidence()).toMatchObject({ untrusted: { at: 3, ip: null }, direct: { at: 3 } });
    for (let i = 0; i < 40; i++) proxies.observePeer(`203.0.113.${i + 10}`, true, trusted, 4);
    expect(warn).toHaveBeenCalledTimes(9);
  });

  it("recognizes lists that trust most of the internet", () => {
    for (const list of ["0.0.0.0/0", "10.0.0.1, ::/0", "128.0.0.0/1", "::ffff:0.0.0.0/96"]) expect(proxies.trustsAnyone(list)).toBe(true);
    for (const list of ["", "10.0.0.0/8", "104.16.0.0/13, 2606:4700::/32", "::1", "::ffff:10.0.0.0/104"]) expect(proxies.trustsAnyone(list)).toBe(false);
  });
});

describe("trusted proxy resolution", () => {
  it("matches exact and CIDR entries for both families, including mapped IPv4", () => {
    const { isTrusted, invalid } = parseTrustedProxies(" 192.0.2.8, 10.2.0.0/16, 2001:db8:1234::/48, fd00::9 ");
    expect(invalid).toEqual([]);
    for (const ip of ["192.0.2.8", "10.2.254.7", "::ffff:10.2.1.1", "2001:db8:1234::ab", "fd00::9", "::1", "127.1.2.3"]) {
      expect(isTrusted(ip)).toBe(true);
    }
    for (const ip of ["192.0.2.9", "10.3.0.0", "2001:db8:4321::ab", "fd00::8"]) expect(isTrusted(ip)).toBe(false);
    expect(normalizeIp("::FFFF:c000:0208")).toBe("192.0.2.8");
    expect(isLoopbackIp("0:0:0:0:0:ffff:7f00:1")).toBe(true);
  });

  it("does not trust malformed allowlist entries or addresses with ports and zone identifiers", () => {
    const malformed = ["proxy.local", "192.0.2.1:80", "192.0.2.0/33", "2001:db8::/129", "::1/1/1", "fe80::1%eth0"];
    const { invalid, isTrusted } = parseTrustedProxies(malformed.join(","));
    expect(invalid).toEqual(malformed);
    expect(isTrusted("192.0.2.1")).toBe(false);
    expect(isTrusted("2001:db8::1")).toBe(false);
  });

  it("ignores all forwarding from an untrusted peer", () => {
    const trusted = parseTrustedProxies();
    expect(resolveClientIp("192.0.2.8", "127.0.0.1", trusted)).toBe("192.0.2.8");
    expect(resolveClientIp("192.0.2.8", undefined, trusted, { realIp: "127.0.0.1" })).toBe("192.0.2.8");
  });

  it("normalizes X-Real-IP from a trusted peer when XFF is absent", () => {
    const trusted = parseTrustedProxies("10.0.0.0/24");
    expect(resolveClientIp("10.0.0.5", undefined, trusted, { realIp: "::ffff:192.0.2.8" })).toBe("192.0.2.8");
    expect(resolveClientIp("10.0.0.5", undefined, trusted, { realIp: "not-an-ip" })).toBeNull();
  });

  it("uses XFF when present, even when X-Real-IP would be usable", () => {
    const trusted = parseTrustedProxies("10.0.0.0/24");
    const headers = { realIp: "192.0.2.8" };
    expect(resolveClientIp("10.0.0.5", "198.51.100.7", trusted, headers)).toBe("198.51.100.7");
    expect(resolveClientIp("10.0.0.5", "not-an-ip", trusted, headers)).toBeNull();
  });

  it("keeps IPv4 and IPv6 trust separate, including on dual-stack sockets", () => {
    const { isTrusted } = parseTrustedProxies("::/0, ::ffff:192.0.2.0/120");
    expect(isTrusted("2001:db8::3")).toBe(true);
    expect(isTrusted("192.0.2.3")).toBe(true);
    expect(isTrusted("::ffff:198.51.100.3")).toBe(false);
    expect(isTrusted("198.51.100.3")).toBe(false);
  });

  it("walks right to left, skips trusted hops and garbage, and ignores the left tail", () => {
    const trusted = parseTrustedProxies("10.0.0.0/24, fd00::/64");
    const forwarded = "203.0.113.99, 2001:0db8::a, not-an-ip, 10.0.0.1, fd00::2";
    expect(resolveClientIp("::ffff:10.0.0.5", forwarded, trusted)).toBe("2001:db8::a");
  });

  it("never falls back to the loopback socket if a forwarding chain is unusable", () => {
    const trusted = parseTrustedProxies("10.0.0.1");
    expect(resolveClientIp("127.0.0.1", undefined, trusted)).toBe("127.0.0.1");
    expect(resolveClientIp("127.0.0.1", undefined, trusted, { hasForwarding: true })).toBeNull();
    expect(resolveClientIp("127.0.0.1", "localhost, 127.0.0.1, 10.0.0.1", trusted)).toBeNull();
  });
});
