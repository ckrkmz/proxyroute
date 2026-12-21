import { Readable } from "stream";
import { isIP } from "node:net";
import {
  MEMORY_CONFIG,
  FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  STALE_SOCKET_ERROR_CODES,
  NON_STALE_SOCKET_ERROR_CODES,
  STALE_SOCKET_ERROR_SUBSTRINGS,
  resolveKeepAliveTimeouts,
  isFreshSocketReplayEnabled,
} from "../config/runtimeConfig.js";
import { dbg } from "./debugLog.js";
import { logUrl } from "./logUrl.js";
import { ensureClaudeCliVersion, applyClaudeCliVersion } from "./claudeCliVersion.js";
import {
  createProviderLookup, fetchRelayUrl, providerUrlPolicyError, resolveProviderTarget, resolveProxyTarget,
} from "../../src/lib/network/providerUrlPolicy.js";
import { buildRelayHeaders } from "../../src/lib/network/relayAuth.js";

const CLAUDE_UA_PROBE = /claude-cli\/\d/;
function hasClaudeCliHeader(headers) {
  if (!headers) return false;
  const values = headers instanceof Headers ? [...headers.values()] : Array.isArray(headers) ? headers.map((h) => h[1]) : Object.values(headers);
  return values.some((v) => typeof v === "string" && CLAUDE_UA_PROBE.test(v));
}

const proxyDispatchers = new Map();
const directDispatchers = new Map();

export function resetDirectDispatchersForTests() {
  directDispatchers.clear();
  proxyDispatchers.clear();
}

export function isStaleSocketError(error) {
  if (!error || error.name === "AbortError" || isTlsCertError(error)) return false;
  const code = error?.cause?.code || error?.code || "";
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

// Always fetch through the package's own undici instance so fetch and the
// Agents below come from the same copy — dispatcher options are only guaranteed
// to match within one undici version.
let undiciFetch = null;
async function rawFetch(url, options) {
  undiciFetch ??= (await import("undici")).fetch;
  return undiciFetch(url, options);
}

// ─── TLS fingerprinting via got-scraping (browser-like JA3) ───────────────
// Disabled: not in use. Kept commented for future re-enable.
// Restore the original block to re-enable per-host JA3 spoofing.
/*
let _gotScraping = null;
let _gotScrapingChecked = false;
const _gotScrapingLoggedHosts = new Set();

async function getGotScraping() {
  if (_gotScrapingChecked) return _gotScraping;
  _gotScrapingChecked = true;
  try {
    const mod = await import("got-scraping");
    _gotScraping = typeof mod.gotScraping === "function" ? mod.gotScraping : null;
    if (_gotScraping) dbg("TLS", "got-scraping loaded (browser-like JA3 enabled)");
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping unavailable, falling back to native fetch: ${e.message}`);
    _gotScraping = null;
  }
  return _gotScraping;
}

async function gotScrapingFetch(url, options) {
  const gs = await getGotScraping();
  if (!gs) return null;

  const method = (options.method || "GET").toUpperCase();
  const headersInit = options.headers || {};
  const headers = headersInit instanceof Headers
    ? Object.fromEntries(headersInit.entries())
    : { ...headersInit };

  return new Promise((resolve, reject) => {
    let settled = false;
    const stream = gs.stream({
      url,
      method,
      headers,
      body: method === "GET" || method === "HEAD" ? undefined : options.body,
      throwHttpErrors: false,
      retry: { limit: 0 },
      timeout: { request: undefined },
      followRedirect: false,
      decompress: true,
    });

    if (options.signal) {
      const onAbort = () => { try { stream.destroy(new Error("aborted")); } catch { } };
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }

    stream.once("response", (res) => {
      if (settled) return;
      settled = true;
      const resHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers || {})) {
        if (Array.isArray(v)) v.forEach((x) => resHeaders.append(k, String(x)));
        else if (v != null) resHeaders.set(k, String(v));
      }
      const body = Readable.toWeb(stream);
      resolve(new Response(body, { status: res.statusCode, statusText: res.statusMessage || "", headers: resHeaders }));
    });

    stream.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

async function tryGotScrapingFetch(url, options) {
  try {
    const res = await gotScrapingFetch(url, options);
    if (res) {
      try {
        const host = new URL(typeof url === "string" ? url : url.toString()).hostname;
        if (!_gotScrapingLoggedHosts.has(host)) {
          _gotScrapingLoggedHosts.add(host);
          dbg("TLS", `using got-scraping for ${host}`);
        }
      } catch { }
    }
    return res;
  } catch (e) {
    console.warn(`[ProxyFetch] got-scraping request failed, fallback to native fetch: ${logUrl(url)}`);
    return null;
  }
}
*/

// DNS cache — use Map to avoid prototype pollution via malformed hostnames
const DNS_CACHE = new Map();
const TLS_CERT_ERRORS = new Set([
  "SELF_SIGNED_CERT_IN_CHAIN",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UNABLE_TO_GET_ISSUER_CERT",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "CERT_HAS_EXPIRED",
  "ERR_TLS_CERT_ALTNAME_INVALID",
]);

function isTlsCertError(err) {
  const code = err?.cause?.code || err?.code;
  return TLS_CERT_ERRORS.has(code);
}
const MITM_BYPASS_HOSTS = [
  "cloudcode-pa.googleapis.com",
  "daily-cloudcode-pa.googleapis.com",
  "api.individual.githubcopilot.com",
  "q.us-east-1.amazonaws.com",
  "codewhisperer.us-east-1.amazonaws.com",
  "api2.cursor.sh",
];
const GOOGLE_DNS_SERVERS = ["8.8.8.8", "8.8.4.4"];
const HTTPS_PORT = 443;
const HTTP_SUCCESS_MIN = 200;
const HTTP_SUCCESS_MAX = 300;

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

/**
 * Resolve real IP using Google DNS (bypass system DNS)
 */
async function resolveRealIP(hostname) {
  const cached = DNS_CACHE.get(hostname);
  if (cached && Date.now() < cached.expiry) return cached.ip;

  try {
    const dns = await import("dns");
    const { promisify } = await import("util");
    const resolver = new dns.Resolver();
    resolver.setServers(GOOGLE_DNS_SERVERS);
    const resolve4 = promisify(resolver.resolve4.bind(resolver));
    const addresses = await resolve4(hostname);
    DNS_CACHE.set(hostname, { ip: addresses[0], expiry: Date.now() + MEMORY_CONFIG.dnsCacheTtlMs });
    return addresses[0];
  } catch (error) {
    console.warn(`[ProxyFetch] DNS resolve failed for ${hostname}:`, error.message);
    return null;
  }
}

/**
 * Check if request should bypass MITM DNS redirect
 */
function shouldBypassMitmDns(url) {
  try {
    const hostname = new URL(url).hostname;
    return MITM_BYPASS_HOSTS.some(host => hostname.includes(host));
  } catch { return false; }
}

function shouldBypassByNoProxy(targetUrl, noProxyValue) {
  const noProxy = normalizeString(noProxyValue);
  if (!noProxy) return false;

  let hostname;
  try { hostname = new URL(targetUrl).hostname.toLowerCase(); } catch { return false; }
  const patterns = noProxy.split(",").map((p) => p.trim().toLowerCase()).filter(Boolean);

  return patterns.some((pattern) => {
    if (pattern === "*") return true;
    if (pattern.startsWith(".")) return hostname.endsWith(pattern) || hostname === pattern.slice(1);
    return hostname === pattern || hostname.endsWith(`.${pattern}`);
  });
}

/**
 * Get proxy URL from environment
 */
function getEnvProxyUrl(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy;
  if (shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  let protocol;
  try { protocol = new URL(targetUrl).protocol; } catch { return null; }

  if (protocol === "https:") {
    return process.env.HTTPS_PROXY || process.env.https_proxy ||
      process.env.ALL_PROXY || process.env.all_proxy;
  }

  return process.env.HTTP_PROXY || process.env.http_proxy ||
    process.env.ALL_PROXY || process.env.all_proxy;
}

/**
 * Resolve a connection's explicit proxy selection.
 */
function resolveConnectionProxyUrl(targetUrl, proxyOptions) {
  const enabled = proxyOptions?.enabled === true || proxyOptions?.connectionProxyEnabled === true;
  if (!enabled) return null;

  const proxyUrlRaw = normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (!proxyUrlRaw) return null;

  const noProxy = normalizeString(proxyOptions?.noProxy ?? proxyOptions?.connectionNoProxy);
  if (noProxy && shouldBypassByNoProxy(targetUrl, noProxy)) return null;

  return proxyUrlRaw;
}

// ISP DPI (VN → api.anthropic.com) RSTs Node's default TLS ClientHello curve
// list; a single curve rewrites the fingerprint enough to pass. Empirically:
// default agent = ECONNRESET 100%, X25519 = through 100%.
const TLS_ECDH_CURVE = process.env.PROXYROUTE_TLS_ECDH_CURVE || "X25519";

// autoSelectFamilyAttemptTimeout = happy eyeballs (RFC 8305): race both address
// families, fall over in 250ms — replaces the old global ipv4first flag, which fixed
// one broken-family network by breaking the other (see claude-code#20240).
// requestTls must stay TLS-options-only (connect-level options belong in `connect`).
const EYEBALLS_CONNECT = { autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 };
function buildConnectOptions(insecure) {
  return { ...EYEBALLS_CONNECT, ecdhCurve: TLS_ECDH_CURVE, ...(insecure ? { rejectUnauthorized: false } : {}) };
}

function evictOldest(cacheMap) {
  if (cacheMap.size >= MEMORY_CONFIG.proxyDispatchersMaxSize) {
    cacheMap.delete(cacheMap.keys().next().value);
  }
}

async function getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout, mode) {
  const cached = directDispatchers.get(key);
  if (cached) return cached;
  const { Agent } = await import("undici");
  evictOldest(directDispatchers);
  const agent = new Agent({
    connect: {
      ...buildConnectOptions(insecure),
      ...(mode !== undefined && { lookup: createProviderLookup(mode), rejectUnauthorized: true }),
    },
    keepAliveTimeout,
    keepAliveMaxTimeout,
  });
  directDispatchers.set(key, agent);
  return agent;
}

/**
 * Shared direct dispatcher with capped keep-alive TTL. Prevents undici from
 * reusing idle sockets that upstream edges (NVIDIA NIM, Cloudflare) silently
 * dropped without sending a TCP RST.
 */
export function getDirectDispatcher(insecure = false, mode) {
  const { keepAliveTimeout, keepAliveMaxTimeout } = resolveKeepAliveTimeouts();
  const key = `direct::${insecure ? "insecure" : "secure"}::${keepAliveTimeout}::${keepAliveMaxTimeout}::${mode}`;
  return getOrCreateDirectAgent(key, insecure, keepAliveTimeout, keepAliveMaxTimeout, mode);
}

/**
 * No-keep-alive retry dispatcher (`keepAliveTimeout: 1ms`) — guarantees a fresh
 * TCP/TLS connection after a poisoned pooled socket or a connect timeout.
 */
export function getFreshRetryDispatcher(insecure = false, mode) {
  const key = `fresh::${insecure ? "insecure" : "secure"}::${mode}`;
  return getOrCreateDirectAgent(
    key,
    insecure,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    mode,
  );
}

function literalAddress(url) {
  return url.hostname.replace(/^\[|\]$/g, "");
}

function addressHost(address) {
  return isIP(address) === 6 ? `[${address}]` : address;
}

// Only rewrite the CONNECT authority. Undici still owns upstream TLS and Host.
function pinnedProxyClient(Pool, origin, options, targetOrigin) {
  const client = new Pool(origin, options);
  const connect = client.connect.bind(client);
  client.connect = async (opts) => {
    const { url, addresses: [address] } = await resolveProviderTarget(targetOrigin, { signal: opts.signal });
    const port = url.port || (url.protocol === "https:" ? "443" : "80");
    const authority = `${addressHost(address)}:${port}`;
    return connect({ ...opts, path: authority, headers: { ...opts.headers, host: authority } });
  };
  return client;
}

async function fetchWithDispatcher(url, options, proxy, insecure, forceFreshSocket, target) {
  const dispatcher = await getDispatcher(proxy, insecure, forceFreshSocket, target);
  if (target && proxy) {
    const headers = new Headers(options.headers);
    headers.set("host", target.url.host);
    options = { ...options, headers };
  }
  return rawFetch(url, { ...options, dispatcher });
}

/**
 * Create proxy or direct dispatcher lazily (undici-compatible).
 * Always returns a dispatcher — the direct path needs the custom Agent too,
 * otherwise the default global agent's ClientHello gets RST-ed by DPI.
 */
async function getDispatcher(proxy, insecure = false, forceFreshSocket = false, target) {
  if (!proxy) {
    return forceFreshSocket ? getFreshRetryDispatcher(insecure, target?.mode) : getDirectDispatcher(insecure, target?.mode);
  }

  const socks = proxy.url.protocol === "socks5:";
  const uri = new URL(proxy.url);
  if (socks) {
    // Undici's SOCKS5 dispatcher resolves destination names at the proxy.
    // Guarded traffic can use it only if the destination is already an IP.
    if (target && isIP(literalAddress(target.url)) !== 4) {
      throw new Error("Blocked URL: guarded SOCKS5 requests require an IPv4 literal destination; use an HTTP(S) CONNECT proxy for named or IPv6 hosts");
    }
    // SOCKS proxy DNS is pinned by its literal address. Undici's SOCKS transport
    // does not support bracketed proxy host literals in its socket connector.
    const address = proxy.addresses.find((value) => isIP(value) === 4);
    if (!address) throw new Error("Blocked URL: SOCKS5 proxy must have an IPv4 address");
    uri.hostname = address;
  }
  const targetOrigin = target?.url.origin;
  const key = JSON.stringify([uri.href, proxy.mode, targetOrigin, target?.mode]);
  if (!proxyDispatchers.has(key)) {
    const { ProxyAgent, Pool } = await import("undici");
    evictOldest(proxyDispatchers);
    const dispatcher = new ProxyAgent({
      uri: uri.href,
      ...(!socks && {
        proxyTls: { ...EYEBALLS_CONNECT, lookup: createProviderLookup(proxy.mode), rejectUnauthorized: true },
        ...(targetOrigin && { clientFactory: (origin, options) => pinnedProxyClient(Pool, origin, options, targetOrigin) }),
      }),
      requestTls: { ecdhCurve: TLS_ECDH_CURVE, rejectUnauthorized: true },
    });
    proxyDispatchers.set(key, dispatcher);
  }

  return proxyDispatchers.get(key);
}

function isBodyReplaySafe(body) {
  return !(body && typeof body.getReader === "function" && body.locked);
}

async function fetchWithTlsFallback(url, options, proxy, forceFreshSocket = false, target) {
  try {
    // Protocol adapters may need Node's HTTP/1 transport on the direct path.
    // Keep proxy/no-proxy resolution and strict-proxy enforcement here.
    if (!proxy && options.directFetch) return await options.directFetch(url, options);
    return await fetchWithDispatcher(url, options, proxy, false, forceFreshSocket, target);
  } catch (err) {
    const isStrictSsl = options.strictTls === true || process.env.STRICT_SSL === "true" || process.env.STRICT_SSL === "1";
    const allowInsecure = process.env.ALLOW_INSECURE_TLS_FALLBACK === "true" || process.env.ALLOW_INSECURE_TLS_FALLBACK === "1";
    if (isTlsCertError(err)) {
      if (proxy || target || isStrictSsl || !allowInsecure || !isBodyReplaySafe(options.body)) throw err;
      console.warn(`[ProxyFetch] TLS cert verification failed, retrying with insecure TLS: ${logUrl(url)}`);
      return await fetchWithDispatcher(url, options, proxy, true, forceFreshSocket, target);
    }

    // Stale keep-alive recovery: a pooled socket died before returning headers. Replay
    // once on the fresh-socket dispatcher instead of waiting out the connect timeout.
    if (
      !proxy
      && !forceFreshSocket
      && !options.directFetch
      && !options.signal?.aborted
      && isBodyReplaySafe(options.body)
      && isFreshSocketReplayEnabled()
      && isStaleSocketError(err)
    ) {
      dbg("FETCH", `stale keep-alive socket, retrying on fresh socket: ${logUrl(url)}`);
      return await fetchWithTlsFallback(url, options, proxy, true, target);
    }
    throw err;
  }
}

/**
 * Create HTTPS request with manual socket connection (bypass DNS)
 */
async function createBypassRequest(parsedUrl, realIP, options) {
  const httpsModule = await import("https");
  const netModule = await import("net");
  // CJS modules expose exports via .default in ESM dynamic import context
  const https = httpsModule.default ?? httpsModule;
  const net = netModule.default ?? netModule;

  return new Promise((resolve, reject) => {
    const socket = new net.Socket();

    socket.connect(HTTPS_PORT, realIP, () => {
      const reqOptions = {
        socket,
        // SNI + cert hostname are validated against the hostname the caller
        // asked for, not the IP we connected to. This keeps the DNS-bypass
        // (avoiding /etc/hosts MITM) while still rejecting on-path attackers
        // that present a different cert. The MITM_BYPASS_HOSTS targets are
        // all public-CA-issued (Google / GitHub / AWS / Cursor) so default
        // verification works without any extra trust store.
        servername: parsedUrl.hostname,
        path: parsedUrl.pathname + parsedUrl.search,
        method: options.method || "POST",
        headers: {
          ...options.headers,
          Host: parsedUrl.hostname,
        },
      };

      const req = https.request(reqOptions, (res) => {
        const response = {
          ok: res.statusCode >= HTTP_SUCCESS_MIN && res.statusCode < HTTP_SUCCESS_MAX,
          status: res.statusCode,
          statusText: res.statusMessage,
          headers: new Map(Object.entries(res.headers)),
          body: Readable.toWeb(res),
          text: async () => {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            return Buffer.concat(chunks).toString();
          },
          json: async () => JSON.parse(await response.text()),
        };
        resolve(response);
      });

      req.on("error", reject);
      if (options.body) {
        req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
      }
      req.end();
    });

    socket.on("error", reject);
  });
}

export async function proxyAwareFetch(url, options = {}, proxyOptions = null) {
  const guardProviderUrl = proxyOptions?.guardProviderUrl === true || Boolean(proxyOptions?.builtinLoopback || proxyOptions?.baseUrl);
  let target;
  if (guardProviderUrl) {
    // Check literals too: Node skips lookup when the input is already an IP.
    target = await resolveProviderTarget(url, { signal: options.signal, builtinLoopback: proxyOptions.builtinLoopback });
    if (options.headers && new Headers(options.headers).has("host")) {
      const headers = new Headers(options.headers);
      headers.delete("host");
      options = { ...options, headers };
    }
    options = { ...options, redirect: "manual", directFetch: undefined };
  }
  const response = await dispatchFetch(url, options, proxyOptions, target);
  if ((guardProviderUrl || (proxyOptions?.vercelRelayUrl && proxyOptions?.relaySecret))
      && response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Upstream returned a redirect (${response.status})`);
  }
  return response;
}

async function dispatchFetch(url, options, proxyOptions, target) {
  // Keep the spoofed Claude Code version current (new models require a minimum CLI version).
  // Refresh in the background: the request uses the version already known, so an
  // unreachable npm registry can never add latency to the chat path.
  if (hasClaudeCliHeader(options?.headers)) {
    void ensureClaudeCliVersion(rawFetch);
    options = { ...options, headers: applyClaudeCliVersion(options.headers) };
  }
  const targetUrl = typeof url === "string" ? url : url.toString();

  // Vercel relay: forward request via relay headers
  const vercelRelayUrl = normalizeString(proxyOptions?.vercelRelayUrl);
  if (vercelRelayUrl) {
    const relaySecret = proxyOptions.relaySecret || undefined;
    if (target) {
      if (!relaySecret) throw new Error("Blocked URL: unsigned relay cannot serve a custom upstream");
      // Edge relays cannot bind their connector to the checked DNS answer.
      if (target.mode !== "public" || target.url.protocol !== "https:" || !isIP(literalAddress(target.url))) {
        throw new Error("Blocked URL: relay requires a public HTTPS IP literal for a custom upstream");
      }
    }
    const headers = buildRelayHeaders(targetUrl, options.method, relaySecret, options.headers);
    headers.delete("host");
    return fetchRelayUrl(vercelRelayUrl, { ...options, headers, redirect: "manual" }, rawFetch);
  }

  const proxyIntended = proxyOptions?.proxyPoolId
    || proxyOptions?.enabled === true
    || proxyOptions?.connectionProxyEnabled === true
    || !!normalizeString(proxyOptions?.url ?? proxyOptions?.connectionProxyUrl);
  if (target?.mode === "loopback") {
    if (proxyIntended) throw new Error("Blocked URL: stock local provider requires a direct connection");
    return fetchWithTlsFallback(url, options, null, false, target);
  }
  const connectionProxyUrl = resolveConnectionProxyUrl(targetUrl, proxyOptions);
  const envProxyUrl = connectionProxyUrl ? null : getEnvProxyUrl(targetUrl);
  const proxyUrl = connectionProxyUrl || envProxyUrl;
  const proxy = proxyUrl ? await resolveProxyTarget(proxyUrl, { signal: options.signal }) : null;
  if (proxy) options = { ...options, redirect: "manual", strictTls: true };
  const forceFreshSocket = proxyOptions?.forceFreshSocket === true || options?.forceFreshSocket === true;

  // Financially metered requests cannot be replayed after an ambiguous
  // transport failure. Preserve proxy selection and require valid TLS.
  if (options.singleAttempt) {
    if (!proxy && proxyOptions?.strictProxy && proxyIntended) {
      throw new Error("Required proxy unavailable");
    }
    return fetchWithDispatcher(url, { ...options, redirect: proxy || target ? "manual" : "error" },
      proxy, false, false, target);
  }

  // Protocol adapters that own their transport (wreq-js TLS impersonation)
  // cannot use an undici dispatcher: they must drive the proxy themselves.
  // Only adapters that declare `proxyCapable` opt in — any other adapter
  // ignores the proxy URL and would leave over the direct interface, so they
  // keep the undici path below.
  // A DNS-based HTTPS proxy must use Undici's guarded lookup to keep SNI.
  if (proxy && options?.directFetch?.proxyCapable === true &&
      (proxy.url.protocol !== "https:" || isIP(literalAddress(proxy.url)))) {
    const adapterProxy = new URL(proxy.url);
    adapterProxy.hostname = addressHost(proxy.addresses[0]);
    try {
      const res = await options.directFetch(url, { ...options, proxyUrl: adapterProxy.href }, adapterProxy.href);
      // Reported only after the adapter that holds the tunnel returned.
      const via = res?.headers?.get?.("x-pr-proxy-via");
      dbg("PROXY", `PROXY ROUTING VERIFIED | ${logUrl(targetUrl)} | transport=adapter | proxy=${logUrl(via || proxyUrl)} | status=${res?.status}`);
      return res;
    } catch (err) {
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${err.message}`);
      }
      throw err;
    }
  }

  // MITM DNS bypass: for known MITM-intercepted hosts, resolve real IP to avoid DNS spoof
  if (!target && shouldBypassMitmDns(targetUrl)) {
    if (proxy) {
      // Proxy resolves DNS externally (not affected by /etc/hosts) — use proxy directly
      try {
        return await fetchWithTlsFallback(url, options, proxy, forceFreshSocket);
      } catch (proxyError) {
        if (isTlsCertError(proxyError) || providerUrlPolicyError(proxyError)) throw proxyError;
        if (proxyOptions?.strictProxy === true) {
          throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
        }
        console.warn(`[ProxyFetch] Proxy failed, falling back to direct bypass: ${logUrl(targetUrl)}`);
      }
    }
    // No proxy — manually resolve real IP to bypass DNS spoof
    try {
      const parsedUrl = new URL(targetUrl);
      const realIP = await resolveRealIP(parsedUrl.hostname);
      if (realIP) return await createBypassRequest(parsedUrl, realIP, options);
    } catch (error) {
      if (isTlsCertError(error)) throw error;
      console.warn(`[ProxyFetch] MITM bypass failed: ${logUrl(targetUrl)}`);
    }
  }

  if (proxy) {
    try {
      return await fetchWithTlsFallback(url, options, proxy, forceFreshSocket, target);
    } catch (proxyError) {
      if (isTlsCertError(proxyError) || providerUrlPolicyError(proxyError)) throw proxyError;
      // If strictProxy is enabled, fail hard instead of falling back to direct
      if (proxyOptions?.strictProxy === true) {
        throw new Error(`[ProxyFetch] Proxy required but failed (strictProxy=true): ${proxyError.message}`);
      }
      console.warn(`[ProxyFetch] Proxy failed, falling back to direct: ${logUrl(targetUrl)}`);
      return fetchWithTlsFallback(url, options, null, forceFreshSocket, target);
    }
  }

  // Strict mode means "never leave over the direct IP". Reaching here with a
  // proxy configured but unresolved is exactly that case — an inactive or
  // empty pool, or every proxy removed — so refuse instead of silently
  // exposing the real address (#4333). The catch blocks above only cover a
  // proxy that was actually tried.
  //
  // Gate on a proxy being *intended*: callers like the Qoder executor set
  // strictProxy to mean "do not replay this request directly if the proxy
  // fails" (a replayed COSY signature returns 403), not "a proxy is required".
  // With nothing configured they must keep working.
  if (proxyOptions?.strictProxy === true && proxyIntended) {
    throw new Error("[ProxyFetch] Proxy required but none resolved (strictProxy=true)");
  }

  // got-scraping disabled — use native fetch directly
  // (Re-enable per-host by wrapping with tryGotScrapingFetch when needed)
  return fetchWithTlsFallback(url, options, null, forceFreshSocket, target);
}

/**
 * Patched global fetch with env-proxy support and MITM DNS bypass
 */
async function patchedFetch(url, options = {}) {
  // Callers with an explicit transport own DNS, TLS and redirect policy.
  if (options.dispatcher) return rawFetch(url, options);
  return proxyAwareFetch(url, options, null);
}

// Idempotency guard — only patch once to avoid wrapping multiple times
if (globalThis.fetch !== patchedFetch) {
  globalThis.fetch = patchedFetch;
}

export default patchedFetch;
