const { BlockList, isIP } = require("node:net");

function normalizeIp(value) {
  const ip = typeof value === "string" ? value.trim() : "";
  const family = isIP(ip);
  if (family === 4) return ip;
  if (family !== 6 || ip.includes("%")) return null;
  const canonical = new URL(`http://[${ip}]`).hostname.slice(1, -1);
  const mapped = /^::ffff:([a-f0-9]+):([a-f0-9]+)$/.exec(canonical);
  if (!mapped) return canonical;
  const high = parseInt(mapped[1], 16), low = parseInt(mapped[2], 16);
  return [high >> 8, high & 255, low >> 8, low & 255].join(".");
}

function isLoopbackIp(value) {
  const ip = normalizeIp(value);
  return ip === "::1" || Boolean(ip?.startsWith("127."));
}

function parseTrustedProxies(value = "") {
  const lists = { 4: new BlockList(), 6: new BlockList() };
  const invalid = [];
  for (const entry of value.split(",").map(s => s.trim()).filter(Boolean)) {
    const [ip, prefix, ...rest] = entry.split("/");
    const family = isIP(ip);
    const bits = family === 4 ? 32 : 128;
    if (!family || ip.includes("%") || rest.length ||
        (prefix !== undefined && (!/^\d{1,3}$/.test(prefix) || Number(prefix) > bits))) {
      invalid.push(entry);
      continue;
    }
    const size = prefix === undefined ? bits : Number(prefix);
    const normalized = normalizeIp(ip);
    if (family === 6 && isIP(normalized) === 4 && size >= 96) {
      // A mapped IPv4 address or subnet names IPv4 peers, too.
      lists[4].addSubnet(normalized, size - 96, "ipv4");
    } else {
      lists[family].addSubnet(ip, size, `ipv${family}`);
    }
  }
  return {
    invalid,
    isTrusted(value) {
      const ip = normalizeIp(value);
      if (!ip) return false;
      const family = isIP(ip);
      // BlockList implicitly matches IPv4 against broad IPv6 ranges; keep
      // families separate so, e.g., ::/0 does not also trust IPv4 peers.
      return isLoopbackIp(ip) || lists[family].check(ip, `ipv${family}`);
    },
  };
}

function resolveClientIp(socketIp, forwardedFor, trusted, { realIp, hasForwarding = false } = {}) {
  const peer = normalizeIp(socketIp);
  if (!peer || !trusted.isTrusted(socketIp)) return peer;
  if (forwardedFor === undefined) {
    if (realIp !== undefined) return normalizeIp(realIp);
    return hasForwarding ? null : peer;
  }
  const hops = String(forwardedFor).split(",");
  for (let i = hops.length - 1; i >= 0; i--) {
    const hop = hops[i].trim();
    const ip = normalizeIp(hop);
    if (ip && !trusted.isTrusted(hop)) return ip;
  }
  // With forwarding present, an unusable chain gives no proof of the client IP.
  return null;
}

// Headers that describe the original scheme/host/port. Next and the dashboard derive the
// Secure cookie flag and (without BASE_URL) the public origin from them, so a direct
// client must not be able to set them; only a trusted proxy hop may.
const FORWARDING_HEADERS = ["forwarded", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port"];

function stripUntrustedForwarding(headers, socketIp, trusted) {
  if (socketIp && trusted.isTrusted(socketIp)) return headers;
  for (const header of FORWARDING_HEADERS) delete headers[header];
  return headers;
}

const privateRanges = new BlockList();
for (const [ip, prefix] of [["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.168.0.0", 16]]) privateRanges.addSubnet(ip, prefix, "ipv4");
for (const [ip, prefix] of [["::1", 128], ["fc00::", 7], ["fe80::", 10]]) privateRanges.addSubnet(ip, prefix, "ipv6");

function isPrivateIp(value) {
  const ip = normalizeIp(value);
  return Boolean(ip) && privateRanges.check(ip, `ipv${isIP(ip)}`);
}

// Ranges this wide trust most of the internet to name the client address.
function trustsAnyone(value = "") {
  return value.split(",").map(s => s.trim()).filter(Boolean).some(entry => {
    const [ip, prefix] = entry.split("/");
    const family = isIP(ip);
    if (!family || prefix === undefined) return false;
    // A mapped IPv4 subnet names IPv4 peers, as in parseTrustedProxies.
    const mapped = family === 6 && Number(prefix) >= 96 && isIP(normalizeIp(ip) ?? "") === 4;
    return mapped ? Number(prefix) - 96 < 8 : Number(prefix) < (family === 4 ? 8 : 16);
  });
}

// Topology evidence for Security Center. Shared by the standalone server and
// Next's separately bundled route handlers; never used for access decisions.
function proxyEvidence() { return globalThis.__prProxyEvidence ||= { logged: { private: new Set(), public: new Set() } }; }

function observePeer(socketIp, viaProxy, trusted, now = Date.now()) {
  const ip = normalizeIp(socketIp);
  if (!ip || trusted.isTrusted(ip)) return;
  const seen = proxyEvidence();
  const reach = isPrivateIp(ip) ? "private" : "public";
  if (reach === "public") seen.direct = { at: now };
  if (!viaProxy) return;
  // Never offer a public address for trust: any client that can reach the port can send these headers.
  seen.untrusted = { at: now, ip: reach === "private" ? ip : null };
  const logged = seen.logged[reach];
  if (logged.size >= 8 || logged.has(ip)) return;
  logged.add(ip);
  console.warn(`[proxy] Ignored forwarding headers from ${ip}. If this is your reverse proxy, add it to ` +
    "TRUSTED_PROXIES and restart. Otherwise block direct access to this port.");
}

function observeMissingHeaders(now = Date.now()) { proxyEvidence().headerless = { at: now }; }

module.exports = {
  isLoopbackIp, isPrivateIp, normalizeIp, observeMissingHeaders, observePeer, parseTrustedProxies, proxyEvidence,
  resolveClientIp, stripUntrustedForwarding, trustsAnyone,
};
