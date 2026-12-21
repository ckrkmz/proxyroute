import {
  assertFetchUrl,
  assertFetchUrlResolved,
  createGuardedLookup,
  getFetchUrlDispatcher,
  isBlockedAddress,
  isBlockedPrivateProviderAddress,
  isNotLoopbackAddress,
  withAbortSignal,
} from "../../shared/utils/ssrfGuard.js";
import { LOCAL_PROVIDER_ORIGINS } from "../../../open-sse/config/localProviders.js";

const PROXY_PROTOCOLS = new Set(["http:", "https:", "socks5:"]);
const ORIGIN_CONFIG = {
  provider: ["PROXYROUTE_ALLOWED_PROVIDER_ORIGINS", "PROXYROUTE_PRIVATE_PROVIDER_ORIGINS"],
  proxy: ["PROXYROUTE_ALLOWED_PROXY_ORIGINS", "PROXYROUTE_PRIVATE_PROXY_ORIGINS"],
};
const REQUEST_TIMEOUT_MS = 10_000;

function blocked(message) {
  return new Error(`Blocked URL: ${message}`);
}

function parseOutboundUrl(raw, kind, { relay = false } = {}) {
  const value = typeof raw === "string" ? raw.trim() : raw instanceof URL ? raw.href : "";
  if (!value || /[\x00-\x20\x7f\\#]/.test(value) || (kind === "proxy" && /[`$]/.test(value))) {
    throw blocked("invalid URL");
  }
  const proxy = kind === "proxy" && !relay;
  if (!proxy && !/^https?:\/\//i.test(value)) throw blocked("expected an absolute HTTP(S) URL");
  let url;
  try {
    url = new URL(proxy && !value.includes("://") ? `http://${value}` : value);
  } catch {
    throw blocked("invalid URL");
  }
  if (!url.hostname || url.hostname.includes("*") ||
      !(proxy ? PROXY_PROTOCOLS.has(url.protocol) : ["http:", "https:"].includes(url.protocol))) {
    throw blocked("unsupported outbound URL scheme");
  }
  if ((!proxy && (url.username || url.password)) || (proxy && (value.includes("?") || !["", "/"].includes(url.pathname)))) {
    throw blocked(proxy ? "expected a proxy origin without a path or query" : "outbound URL credentials are not supported");
  }
  if (relay && url.protocol !== "https:") throw blocked("relay URL must use HTTPS");
  if (url.protocol === "socks5:") {
    // Special-scheme parsing canonicalizes IP and international hostnames, even
    // though WHATWG treats socks5: as a non-special scheme.
    try {
      url.hostname = new URL(`http://${url.hostname}`).hostname;
      url.port ||= "1080";
    } catch {
      throw blocked("invalid proxy host");
    }
  }
  return url;
}

function originKey(url) {
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

function configuredOrigins(name, kind) {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  return new Set(raw.split(",").map((entry) => {
    try {
      const url = parseOutboundUrl(entry, kind);
      if (!entry.includes("://") || url.username || url.password || url.search ||
          entry.includes("?") || !["", "/"].includes(url.pathname)) throw blocked("expected an origin");
      return originKey(url);
    } catch {
      throw blocked(`invalid origin in ${name}`);
    }
  }));
}

function outboundMode(url, kind, { builtinLoopback, publicOnly = false } = {}) {
  const origin = originKey(url);
  if (!publicOnly && kind === "provider" && builtinLoopback && origin === LOCAL_PROVIDER_ORIGINS[builtinLoopback]) return "loopback";
  const [allowedEnv, privateEnv] = ORIGIN_CONFIG[kind];
  const allowed = configuredOrigins(allowedEnv, kind);
  const isPrivateException = !publicOnly && configuredOrigins(privateEnv, kind)?.has(origin);
  if (allowed && !allowed.has(origin) && !isPrivateException) {
    throw blocked(`origin is not in ${allowedEnv} or ${privateEnv}`);
  }
  if (kind === "provider" && url.protocol !== "https:" && !isPrivateException && !allowed?.has(origin)) {
    throw blocked("provider URL must use HTTPS unless its origin is explicitly allowed");
  }
  return isPrivateException ? "private" : "public";
}

function resolveChecked(url, mode, { requireResolution, signal }) {
  // Give the DNS guard a URL with the same authority but no proxy credentials.
  const addressUrl = new URL(`http://${url.host}/`);
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return withAbortSignal(() => assertFetchUrlResolved(addressUrl, {
    allowPrivate: mode === "private", loopbackOnly: mode === "loopback", requireResolution,
  }), signal ? AbortSignal.any([signal, timeout]) : timeout);
}

export async function resolveProviderTarget(rawUrl, { requireResolution = true, signal, builtinLoopback, publicOnly } = {}) {
  const url = parseOutboundUrl(rawUrl, "provider");
  const mode = outboundMode(url, "provider", { builtinLoopback, publicOnly });
  const addresses = await resolveChecked(url, mode, { requireResolution, signal });
  return { url, mode, addresses };
}

// Save-time validation tolerates transient DNS failure; transport checks never do.
export async function assertProviderUrl(url, options = {}) {
  return (await resolveProviderTarget(url, { requireResolution: false, ...options })).addresses;
}

export async function assertProviderBaseUrl(url, options) {
  if (typeof url !== "string" || /[?#]/.test(url)) {
    throw blocked("expected a base URL without a query or fragment");
  }
  await assertProviderUrl(url, options);
}

export function createProviderLookup(mode) {
  return createGuardedLookup(mode === "loopback" ? isNotLoopbackAddress :
    mode === "private" ? isBlockedPrivateProviderAddress : isBlockedAddress);
}

export function hasConfigurableProviderBase(provider, data) {
  return Boolean(data?.baseUrl || (provider === "azure" && (data?.azureEndpoint || process.env.AZURE_ENDPOINT)));
}

export async function assertConnectionProviderUrls(provider, data) {
  for (const key of ["baseUrl", ...(provider === "azure" ? ["azureEndpoint"] : []), ...(provider === "kimchi" ? ["kimchiEndpoint"] : [])]) {
    if (data?.[key] != null && data[key] !== "") await assertProviderBaseUrl(data[key]);
  }
}

export function builtinLoopbackProvider(provider, data) {
  return Object.hasOwn(LOCAL_PROVIDER_ORIGINS, provider) && !data?.baseUrl &&
    !(provider === "searxng" && process.env.SEARXNG_URL?.trim()) ? provider : undefined;
}

export function assertProxyConfigUrl(rawUrl, { relay = false } = {}) {
  const url = parseOutboundUrl(rawUrl, "proxy", { relay });
  const mode = outboundMode(url, "proxy");
  // Reject forbidden hostnames and literals before settings become process env.
  assertFetchUrl(`http://${url.host}/`, { allowPrivate: mode === "private" });
  return { url, mode };
}

export async function resolveProxyTarget(rawUrl, { relay, requireResolution = true, signal } = {}) {
  const { url, mode } = assertProxyConfigUrl(rawUrl, { relay });
  const addresses = await resolveChecked(url, mode, { requireResolution, signal });
  return { url, mode, addresses };
}

async function fetchChecked(rawUrl, init, resolve, transport = fetch) {
  const signal = init.signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const { url, mode } = await resolve(rawUrl, { signal });
  let headers = init.headers;
  if (headers && new Headers(headers).has("host")) {
    headers = new Headers(headers);
    headers.delete("host");
  }
  const response = await transport(url.href, {
    ...init, headers, signal, redirect: "manual", dispatcher: getFetchUrlDispatcher(mode),
  });
  if (init.redirect !== "manual" && response.status >= 300 && response.status < 400 && response.status !== 304) {
    await response.body?.cancel().catch(() => {});
    throw blocked("redirects are disabled");
  }
  return response;
}

export function fetchProviderUrl(url, init = {}, { builtinLoopback, publicOnly } = {}) {
  return fetchChecked(url, init, (raw, options) => resolveProviderTarget(raw, { ...options, builtinLoopback, publicOnly }));
}

export function fetchRelayUrl(url, init = {}, transport) {
  return fetchChecked(url, init, (raw, options) => resolveProxyTarget(raw, { ...options, relay: true }), transport);
}

export function providerUrlPolicyError(error) {
  const seen = new Set();
  for (let candidate = error; candidate && !seen.has(candidate); candidate = candidate.cause) {
    seen.add(candidate);
    if (candidate.message?.startsWith("Blocked URL:")) return candidate.message;
    if (candidate.code === "ERR_INVALID_URL") return "Blocked URL: invalid URL";
  }
  return null;
}
