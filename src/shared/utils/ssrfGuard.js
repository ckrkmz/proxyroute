// SSRF guard: block internal/private/metadata targets for server-side fetch.
//
// Three layers, each closing a distinct bypass class documented in #3714:
//   1. assertPublicUrl        - synchronous literal-IP/hostname checks (cheap, for
//                                immediate rejection of obviously-bad input at request-build time).
//   2. assertPublicUrlResolved - adds DNS resolution so a hostname that merely
//                                *resolves* to a private/loopback address (e.g. a
//                                nip.io/sslip.io wildcard-DNS domain, or an attacker's
//                                own domain pointed at 127.0.0.1) is also rejected.
//   3. fetchPublic             - wraps fetch() with manual redirect handling so a
//                                validated public URL can't 30x its way to an
//                                internal target without the redirect target being
//                                re-validated through layer 2 first.
//
// Layer 1 alone previously had matching bugs, not just missing coverage: hostname
// checks ran on the raw string without normalizing a trailing dot ("localhost."),
// and the IPv6 check only recognized one textual representation of an IPv4-mapped
// address (dotted "::ffff:a.b.c.d") while Node/WHATWG URL parsing can normalize the
// same address to hex form ("::ffff:7f00:1") — a mismatch, not an oversight.

import dns from "node:dns";
import { isIP } from "node:net";
import { Agent } from "undici";
import trustedProxies from "../../../trusted-proxies.cjs";

const BLOCKED_HOSTNAMES = new Set(["localhost", "ip6-localhost", "ip6-loopback"]);
const BLOCKED_SUFFIXES = [".internal", ".local", ".localhost", ".home.arpa"];
const METADATA_HOSTNAMES = new Set(["metadata", "metadata.google.internal", "instance-data", "instance-data.ec2.internal"]);

// Parse dotted IPv4 to 32-bit integer, or null if not a valid IPv4 literal.
function ipv4ToInt(host) {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    value = value * 256 + octet;
  }
  return value >>> 0;
}

// Reserved IPv4 ranges as [startInt, maskBits] barred even for trusted hosts.
const ALWAYS_BLOCKED_V4_RANGES = [
  [0, 8], // unspecified/current network
  [ipv4ToInt("127.0.0.0"), 8],
  [ipv4ToInt("169.254.0.0"), 16], // includes cloud metadata
  [ipv4ToInt("100.100.100.200"), 32], // cloud metadata
  [ipv4ToInt("168.63.129.16"), 32], // cloud platform services
  [ipv4ToInt("192.0.0.0"), 24],
  [ipv4ToInt("192.0.2.0"), 24],
  [ipv4ToInt("192.88.99.0"), 24],
  [ipv4ToInt("198.18.0.0"), 15],
  [ipv4ToInt("198.51.100.0"), 24],
  [ipv4ToInt("203.0.113.0"), 24],
  [ipv4ToInt("224.0.0.0"), 3], // multicast and reserved
];
const BLOCKED_V4_RANGES = [
  ...ALWAYS_BLOCKED_V4_RANGES,
  [ipv4ToInt("10.0.0.0"), 8],
  [ipv4ToInt("100.64.0.0"), 10], // CGNAT — also used by some cloud metadata proxies
  [ipv4ToInt("172.16.0.0"), 12],
  [ipv4ToInt("192.168.0.0"), 16],
];

function isBlockedIpv4Int(ip, ranges) {
  return ranges.some(([base, bits]) => {
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    return (ip & mask) === (base & mask);
  });
}

function parseHextets(s) {
  if (s === "") return [];
  const segs = s.split(":");
  const out = [];
  for (const seg of segs) {
    if (!/^[0-9a-f]{1,4}$/.test(seg)) return null;
    out.push(parseInt(seg, 16));
  }
  return out;
}

// Parse any textual IPv6 representation (including an embedded dotted-IPv4 tail,
// "::" compression in any position, and full/partial forms) into 8 16-bit groups.
// Returns null if the string isn't a valid IPv6 literal. Parsing into groups once
// and reasoning about the numeric value — rather than pattern-matching the source
// string — is what makes this immune to "which textual form did the URL parser
// pick" bugs: "::ffff:127.0.0.1" and "::ffff:7f00:1" produce identical groups.
function parseIPv6ToGroups(rawHost) {
  let host = rawHost.toLowerCase();

  const v4TailMatch = host.match(/(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  let v4Groups = null;
  if (v4TailMatch) {
    const v4Int = ipv4ToInt(v4TailMatch[1]);
    if (v4Int === null) return null;
    v4Groups = [(v4Int >>> 16) & 0xffff, v4Int & 0xffff];
    host = host.slice(0, host.length - v4TailMatch[1].length);
    if (host.endsWith("::")) {
      // "::" compression marker itself — leave both colons, the removed IPv4
      // fills the gap it represents.
    } else if (host.endsWith(":")) {
      host = host.slice(0, -1); // was just the "prevgroup:ipv4" separator
    }
  }

  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  let groups;
  if (doubleColonParts.length === 2) {
    const head = parseHextets(doubleColonParts[0]);
    const tail = parseHextets(doubleColonParts[1]);
    if (head === null || tail === null) return null;
    const v4Len = v4Groups ? v4Groups.length : 0;
    const missing = 8 - head.length - tail.length - v4Len;
    if (missing < 0) return null;
    groups = [...head, ...new Array(missing).fill(0), ...tail, ...(v4Groups || [])];
  } else {
    const all = parseHextets(host);
    if (all === null) return null;
    groups = [...all, ...(v4Groups || [])];
  }
  return groups.length === 8 ? groups : null;
}

function isBlockedIpv6Groups(g, allowPrivate, v4Ranges) {
  const isZero = (n) => g[n] === 0;
  // loopback ::1
  if ([0, 1, 2, 3, 4, 5, 6].every(isZero) && g[7] === 1) return true;
  // unspecified ::
  if (g.every((x) => x === 0)) return true;
  // Link-local, deprecated site-local, multicast and documentation space.
  if ((g[0] & 0xffc0) === 0xfe80) return true;
  if ((g[0] & 0xffc0) === 0xfec0 || (g[0] & 0xff00) === 0xff00) return true;
  if (g[0] === 0x2001 && (g[1] === 0xdb8 || g[1] < 0x200)) return true; // documentation / IETF special assignments
  if ((g[0] & 0xfff0) === 0x3ff0 || g[0] === 0x2002) return true; // documentation / 6to4
  if ((g[0] & 0xfe00) === 0xfc00) {
    return !allowPrivate || (g[0] === 0xfd00 && g[1] === 0x0ec2 && [2, 3, 4, 5, 6].every(isZero) && g[7] === 0x254);
  }
  // IPv4-mapped ::ffff:0:0/96 (0:0:0:0:0:ffff:a.b.c.d — the 0xffff marker is
  // group index 5) and NAT64 well-known prefix 64:ff9b::/96 — both embed a
  // real IPv4 address in the low 32 bits; check it against the same IPv4
  // blocklist regardless of which prefix wraps it.
  const low32 = ((g[6] << 16) | g[7]) >>> 0;
  if ([0, 1, 2, 3, 4].every(isZero) && g[5] === 0xffff) return isBlockedIpv4Int(low32, v4Ranges);
  if (g[0] === 0x0064 && g[1] === 0xff9b) {
    return ![2, 3, 4, 5].every(isZero) || isBlockedIpv4Int(low32, v4Ranges);
  }
  // IPv4-compatible ::a.b.c.d/96 (deprecated, still parseable) — excludes :: and ::1
  // which already matched above.
  if ([0, 1, 2, 3, 4, 5].every(isZero) && low32 !== 0 && low32 !== 1) return isBlockedIpv4Int(low32, v4Ranges);
  return (g[0] & 0xe000) !== 0x2000; // only globally allocated unicast space
}

function normalizeHost(hostname) {
  // A trailing dot marks an FQDN and is semantically insignificant
  // ("localhost." and "localhost" are the same host) but was being compared
  // as a literal character, letting it slip past every string-based check.
  return hostname.toLowerCase().replace(/\.+$/, "");
}

// True when a literal IPv4/IPv6 address is loopback, private, link-local,
// unspecified or another reserved range (including IPv4 embedded in IPv6).
// Non-IP strings return false; callers that resolve hostnames pass the answers.
export function isBlockedAddress(host, allowPrivate = false) {
  const v4Ranges = allowPrivate ? ALWAYS_BLOCKED_V4_RANGES : BLOCKED_V4_RANGES;
  const ipv4 = ipv4ToInt(host);
  if (ipv4 !== null) return isBlockedIpv4Int(ipv4, v4Ranges);
  if (host.includes(":") && host.includes("%")) return true;
  const groups = host.includes(":") && parseIPv6ToGroups(host.replace(/^\[|\]$/g, ""));
  return Boolean(groups && isBlockedIpv6Groups(groups, allowPrivate, v4Ranges));
}

function isBlockedHost(host) {
  return METADATA_HOSTNAMES.has(host) || BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) ||
    (!host.includes(".") && !isIP(host.replace(/^\[|\]$/g, ""))) || isBlockedAddress(host);
}

// Throw if URL targets a non-public host by literal hostname/IP alone (no DNS
// resolution — see assertPublicUrlResolved for that). Caller should map to 400.
export function assertPublicUrl(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");
}

// Async: assertPublicUrl plus DNS resolution of non-literal hostnames, so a
// domain that merely *resolves* to a private/loopback/metadata address (wildcard-DNS
// services like nip.io/sslip.io, or an attacker-controlled domain with an A record
// pointed at 127.0.0.1) is rejected too, not just IPs typed directly into the URL.
export async function assertPublicUrlResolved(rawUrl, { requireResolution = false } = {}) {
  const parsed = new URL(rawUrl);
  const host = normalizeHost(parsed.hostname);
  if (isBlockedHost(host)) throw new Error("Blocked URL: internal host");
  return assertResolvedAddresses(parsed.hostname, isBlockedAddress, requireResolution);
}

// For destinations explicitly trusted by the operator, keep the hard ban on
// loopback, link-local and unspecified addresses, including embedded IPv4.
export async function assertNoAlwaysBlockedAddressResolved(rawUrl) {
  const { hostname } = new URL(rawUrl);
  const isAlwaysBlocked = (address) => isBlockedAddress(address, true);
  if (isAlwaysBlocked(hostname)) throw new Error("Blocked URL: reserved address");
  await assertResolvedAddresses(hostname, isAlwaysBlocked, true);
}

async function assertResolvedAddresses(host, isBlocked, requireResolution) {
  // Already a literal IPv4/IPv6 address — isBlockedHost above already covered it,
  // no DNS lookup applies (and dns.lookup would just echo it back anyway).
  const bracketless = host.replace(/^\[|\]$/g, "");
  if (isIP(bracketless)) {
    if (isBlocked(bracketless)) throw new Error("Blocked URL: reserved address");
    return [bracketless];
  }

  let addresses;
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true });
  } catch {
    if (requireResolution) throw new Error("Blocked URL: hostname could not be resolved");
    // Preserve the default behavior for callers that let fetch report DNS errors.
    return;
  }
  if (requireResolution && !addresses.length) {
    throw new Error("Blocked URL: hostname could not be resolved");
  }
  if (addresses.some(({ address, family }) => isIP(address) !== family || !family || isBlocked(address))) {
    throw new Error("Blocked URL: hostname resolves to an internal host");
  }
  return addresses.map(({ address }) => address);
}

// Connect-time check that closes the DNS-rebinding gap: the checks above resolve
// the name once, then fetch resolves it again and may get a different (private)
// answer. This lookup validates the exact answers handed to the socket, so the
// address that is checked is the address that is connected to.
export function createGuardedLookup(isBlocked = (address) => isBlockedAddress(address), resolve = dns.lookup) {
  return function guardedLookup(host, options, callback) {
    if (typeof options === "function") { callback = options; options = {}; }
    resolve(host, { all: true, verbatim: true }, (err, answers) => {
      if (err) return callback(err);
      if (!answers?.length) return callback(new Error("Blocked URL: hostname could not be resolved"));
      if (answers.some(({ address, family }) => isIP(address) !== family || !family || isBlocked(address))) {
        return callback(new Error("Blocked URL: hostname resolves to an internal host"));
      }
      const family = Number(options?.family);
      const selected = family ? answers.filter((answer) => answer.family === family) : answers;
      if (!selected.length) return callback(new Error("Blocked URL: hostname has no address for the requested family"));
      if (options?.all) return callback(null, selected);
      callback(null, selected[0].address, selected[0].family);
    });
  };
}

// Shared dispatchers. Passing a dispatcher also bypasses the global proxy
// wrapper (open-sse/utils/proxyFetch.js), which would otherwise resolve the
// name itself and could hand the request to a proxy that reaches internal hosts.
let publicDispatcher;
let reservedOnlyDispatcher;
let privateProviderDispatcher;
let loopbackDispatcher;
export function getPublicDispatcher() {
  publicDispatcher ??= new Agent({ connect: { lookup: createGuardedLookup(), rejectUnauthorized: true } });
  return publicDispatcher;
}
// For operator-trusted hosts: private ranges allowed, loopback/link-local/unspecified not.
export function getReservedOnlyDispatcher() {
  reservedOnlyDispatcher ??= new Agent({
    connect: { lookup: createGuardedLookup((address) => isBlockedAddress(address, true)) },
  });
  return reservedOnlyDispatcher;
}

export const isBlockedPrivateProviderAddress = (address) =>
  isBlockedAddress(address, true) && !trustedProxies.isLoopbackIp(address.replace(/^\[|\]$/g, ""));

export const isNotLoopbackAddress = (address) => !trustedProxies.isLoopbackIp(address.replace(/^\[|\]$/g, ""));

export function assertFetchUrl(rawUrl, { allowPrivate = false, loopbackOnly = false } = {}) {
  let url;
  try { url = new URL(rawUrl); } catch { throw new Error("Blocked URL: invalid URL"); }
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Blocked URL: expected an HTTP(S) URL without credentials");
  }
  if (METADATA_HOSTNAMES.has(normalizeHost(url.hostname))) throw new Error("Blocked URL: reserved hostname");
  if (!allowPrivate && !loopbackOnly) assertPublicUrl(url);
  const address = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(address) && (loopbackOnly ? isNotLoopbackAddress(address) : allowPrivate && isBlockedPrivateProviderAddress(address))) {
    throw new Error("Blocked URL: reserved address");
  }
  return url;
}

export async function assertFetchUrlResolved(rawUrl, { allowPrivate = false, loopbackOnly = false, requireResolution = true } = {}) {
  const url = assertFetchUrl(rawUrl, { allowPrivate, loopbackOnly });
  const isBlocked = loopbackOnly ? isNotLoopbackAddress : allowPrivate ? isBlockedPrivateProviderAddress : isBlockedAddress;
  return assertResolvedAddresses(url.hostname, isBlocked, requireResolution);
}

export function getFetchUrlDispatcher(mode = "public") {
  if (mode === "loopback") {
    return loopbackDispatcher ??= new Agent({ connect: { lookup: createGuardedLookup(isNotLoopbackAddress), rejectUnauthorized: true } });
  }
  if (mode === "private") {
    return privateProviderDispatcher ??= new Agent({ connect: { lookup: createGuardedLookup(isBlockedPrivateProviderAddress), rejectUnauthorized: true } });
  }
  return getPublicDispatcher();
}

export async function withAbortSignal(check, signal) {
  if (!signal) return check();
  signal.throwIfAborted();
  let abort;
  try {
    return await Promise.race([new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    }), check()]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// fetch() with SSRF-safe manual redirect handling: each hop's target is
// re-validated through assertPublicUrlResolved before being followed, so a
// validated public URL can't 30x its way to an internal target. Bounded to
// maxRedirects hops (fetch's own default following behavior has no bound
// relevant here since we never let it auto-follow).
export async function fetchPublic(url, init = {}, { maxRedirects = 5 } = {}) {
  const signal = init.signal;
  const dispatcher = getPublicDispatcher();
  let currentUrl = url;
  let options = init;
  for (let hop = 0; ; hop++) {
    await withAbortSignal(() => assertFetchUrlResolved(currentUrl), signal);
    const res = await fetch(currentUrl, { ...options, redirect: "manual", dispatcher });
    const isRedirect = [301, 302, 303, 307, 308].includes(res.status);
    const location = isRedirect ? res.headers.get("location") : null;
    if (!location) return res;
    if (init.redirect === "manual") return res;
    await res.body?.cancel().catch(() => {});
    if (init.redirect === "error") throw new Error("Blocked URL: redirects are disabled");
    if (hop >= maxRedirects) throw new Error("Blocked URL: too many redirects");
    const next = new URL(location, currentUrl);
    const previous = new URL(currentUrl);
    if (previous.protocol === "https:" && next.protocol !== "https:") {
      throw new Error("Blocked URL: insecure redirect");
    }
    // Only replay safe reads across origins, and carry no caller-supplied headers.
    if (next.origin !== previous.origin) {
      if (!["GET", "HEAD"].includes(String(options.method || "GET").toUpperCase()) || options.body) {
        throw new Error("Blocked URL: cross-origin redirect");
      }
      options = { ...options, headers: undefined };
    }
    currentUrl = next.toString();
  }
}
