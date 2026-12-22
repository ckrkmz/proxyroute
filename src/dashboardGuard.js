import { NextResponse } from "next/server";
import { getSettings, validateApiKey, admitApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";
import { ADMIN, VIEWER } from "@/lib/auth/dashboardRoles";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { hasTrustedPeerHeaders, isVerifiedLoopbackPeer } from "@/lib/auth/trustedPeer";
import { PASSWORD_SETUP_API, PASSWORD_SETUP_PAGE } from "@/lib/auth/dashboardPassword";
import trustedProxies from "../trusted-proxies.cjs";

function admissionError(body, status, headers) {
  return NextResponse.json(body, { status, headers: { ...headers, "X-Request-Id": crypto.randomUUID() } });
}

const CLI_TOKEN_HEADER = "x-pr-cli-token";
const CLI_TOKEN_SALT = "pr-cli-auth";

let cachedCliToken = null;
async function getCliToken() {
  if (!cachedCliToken) cachedCliToken = await getConsistentMachineId(CLI_TOKEN_SALT);
  return cachedCliToken;
}

export async function hasValidCliToken(request) {
  const token = request.headers.get(CLI_TOKEN_HEADER);
  if (!token) return false;
  return token === await getCliToken();
}

// Public API paths — no auth required (LLM API has its own key auth inside handler).
const PUBLIC_API_PATHS = new Set([
  "/api/health",
  "/api/init",
  "/api/locale",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/status",
  "/api/auth/oidc/start",
  "/api/auth/oidc/callback",
  "/api/auth/saml/start",
  "/api/auth/saml/acs",
  "/api/auth/saml/metadata",
  "/api/version",
  "/api/settings/require-login",
]);

const DASHBOARD_WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const IDP_CALLBACK_PATHS = new Set(["/api/auth/saml/acs", "/api/auth/oidc/callback"]);

function httpOrigin(value) {
  if (!value) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

function hasTrustedProxyPeer(request) {
  return hasTrustedPeerHeaders(request) && trustedProxies.parseTrustedProxies(process.env.TRUSTED_PROXIES)
    .isTrusted(request.headers.get("x-pr-socket-ip"));
}

// Explain a rejected sign-in or change that a proxy setting causes. A cross-site
// request behind a correct proxy keeps the generic message.
export function proxyProblem(request) {
  if (!hasTrustedPeerHeaders(request)) return null;
  if (!request.headers.get("x-pr-via-proxy")) {
    const origin = httpOrigin(request.headers.get("origin"));
    if (!isLoopbackPeer(request) || !origin || !isLoopbackHostname(request.headers.get("host")) ||
        isLoopbackHostname(new URL(origin).host)) return null;
    trustedProxies.observeMissingHeaders();
    return "The reverse proxy does not forward the original host and client address. " +
      "Set the Host, X-Forwarded-For and X-Forwarded-Proto headers in the proxy.";
  }
  if (!hasTrustedProxyPeer(request)) {
    return "This server does not trust the reverse proxy yet. Add the proxy address to TRUSTED_PROXIES " +
      "and restart ProxyRoute. The server log shows the address.";
  }
  return request.headers.get("x-forwarded-proto") === "https" ? null :
    "The reverse proxy does not report HTTPS. Open the https:// address and set X-Forwarded-Proto in the proxy.";
}

function parseHost(host, protocol = "http:") {
  if (!host || /[/\\?#@,%\s]/.test(host)) return null;
  try { return new URL(`${protocol}//${host}`); } catch { return null; }
}

function configuredDashboardOrigins(settings) {
  return [process.env.NEXT_PUBLIC_BASE_URL, process.env.BASE_URL, settings?.baseUrl].map(httpOrigin).filter(Boolean);
}

function allowsDashboardHost(request, settings) {
  const isAllowed = (host) => isLoopbackHostname(host) || configuredDashboardOrigins(settings).some(origin => {
    const url = new URL(origin);
    return parseHost(host, url.protocol)?.host === url.host;
  });
  if (!isAllowed(request.headers.get("host"))) return false;
  const forwardedHost = request.headers.get("x-forwarded-host");
  return forwardedHost === null || !hasTrustedProxyPeer(request) || isAllowed(forwardedHost);
}

function dashboardRequestOrigin(request) {
  const url = new URL(request.url);
  const stampedPeer = hasTrustedPeerHeaders(request);
  const proxyPeer = hasTrustedProxyPeer(request);
  const host = (proxyPeer && request.headers.get("x-forwarded-host")) || request.headers.get("host") || url.host;
  const forwardedProto = proxyPeer && request.headers.get("x-forwarded-proto");
  // The standalone wrapper listens over HTTP. Only a trusted proxy can report TLS termination.
  const protocol = forwardedProto ? `${forwardedProto}:` : stampedPeer ? "http:" : url.protocol;
  if (!["http:", "https:"].includes(protocol)) return null;
  return parseHost(host, protocol)?.origin ?? null;
}

function allowsDashboardWriteOrigin(request, requireOrigin, settings) {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");
  // Scripts without a session can omit both headers. A present header still has to match.
  if (origin === null && referer === null) return !requireOrigin;
  const source = origin ?? httpOrigin(referer);
  if (!source) return false;
  return source === dashboardRequestOrigin(request) || configuredDashboardOrigins(settings).includes(source);
}

// Proxy runs before rewrites. Use the target path for all admission policy
// decisions, including the legacy and doubled aliases in next.config.mjs.
function llmApiPath(pathname) {
  const path = pathname.replace(/\/$/, "");
  if (/^\/api\/v1(?:beta)?(?:\/|$)/.test(path)) return path;
  if (/^\/codex(?:\/|$)/i.test(path)) return "/api/v1/responses";
  if (/^\/(?:responses|systemone)$/i.test(path)) return `/api/v1${path.toLowerCase()}`;
  const alias = /^(\/(?:v1\/v1|v1beta|v1))(?=\/|$)/i.exec(path);
  if (!alias) return null;
  const target = alias[0].toLowerCase() === "/v1beta" ? "/api/v1beta" : "/api/v1";
  return target + path.slice(alias[0].length);
}

function isModelListPath(apiPath, decodedPath) {
  return [apiPath, llmApiPath(decodedPath)].some((path) => /^\/api\/v1\/models(?:\/|$)/.test(path));
}

function gatewayReadUsesUpstream(path) {
  return path === "/api/v1/audio/voices" || /^\/api\/v1\/videos\/[^/]+$/.test(path) ||
    (path !== "/api/v1/models/info" && /^\/api\/v1\/models(?:\/|$)/.test(path));
}

// Always require JWT token regardless of requireLogin setting
const ALWAYS_PROTECTED = [
  "/api/shutdown",
  "/api/settings/database",
  "/api/version/shutdown",
  "/api/version/update",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/oauth/minimax-code/lease",
  "/api/oauth/minimax-code-global/lease",
];

// Exact normalized paths only. Keep in sync with docs/architecture/rbac.md.
const VIEWER_READ_PATHS = new Set([
  "/api/notifications", "/api/usage/chart", "/api/usage/stats", "/api/usage/providers", "/api/providers/summary",
  "/api/models", "/api/combos",
]);

function viewerMayAccess(request) {
  const { pathname, searchParams } = request.nextUrl;
  // This own-session action refreshes the idle deadline; it changes no dashboard data.
  if (pathname === "/api/auth/activity" && request.method === "POST") return true;
  if (request.method !== "GET" && request.method !== "HEAD") return false;
  if (pathname === "/api/keys") {
    return searchParams.size === 1 && searchParams.get("view") === "summary";
  }
  return VIEWER_READ_PATHS.has(pathname);
}

// Routes that spawn child processes or read host secrets — restrict to localhost.
const LOCAL_ONLY_PATHS = [
  "/api/cli-tools/cowork-settings",
  "/api/cli-tools/antigravity-mitm",
  "/api/mcp/",
  "/api/tunnel/tailscale-install",
  "/api/tunnel/tailscale-enable",
  "/api/tunnel/tailscale-disable",
  "/api/tunnel/tailscale-check",
  "/api/tunnel/enable",
  "/api/tunnel/disable",
  "/api/oauth/cursor/auto-import",
  "/api/oauth/kiro/auto-import",
  "/api/oauth/zed/auto-import",
  "/api/oauth/minimax-code/lease",
  "/api/oauth/minimax-code-global/lease",
  "/api/auth/reset-password",
  "/api/headroom/start",
  "/api/headroom/stop",
  "/api/headroom/restart",
  "/api/headroom/extras",
  "/api/headroom/proxy",
];

// Accept a browser Origin hostname or the development server's Host header.
function isLoopbackHostname(h) {
  const name = parseHost(h)?.hostname;
  if (!name) return false;
  return name === "localhost" || /^(?:[a-z0-9-]+\.)+localhost$/.test(name) ||
    trustedProxies.isLoopbackIp(name.replace(/^\[|\]$/g, ""));
}

function isLoopbackPeer(request) {
  if (hasTrustedPeerHeaders(request)) {
    return isVerifiedLoopbackPeer(request);
  }
  // Bare `next dev` forks its server, so the wrapper never loads and no peer address
  // reaches us. Host is spoofable, so this stays confined to development.
  if (process.env.NODE_ENV === "development") {
    return isLoopbackHostname(request.headers.get("host"));
  }
  return false;
}

export function isDirectLoopbackPeer(request) {
  // Stamped by custom-server.js when forwarding headers exist: request came through
  // a reverse proxy, so the loopback socket is the proxy hop, not the end-user.
  if (hasTrustedPeerHeaders(request) && request.headers.get("x-pr-via-proxy")) return false;
  return isLoopbackPeer(request);
}

export function isLocalRequest(request, settings) {
  if (!isDirectLoopbackPeer(request) || !allowsDashboardHost(request, settings)) return false;
  const origin = request.headers.get("origin");
  if (origin) {
    try {
      if (!isLoopbackHostname(new URL(origin).hostname)) return false;
    } catch { return false; }
  }
  return true;
}

export function isLocalPasswordSetup(request, settings) {
  return isVerifiedLoopbackPeer(request) && isLocalRequest(request, settings);
}

function isPublicLlmApi(pathname) {
  return llmApiPath(pathname) !== null;
}

function extractApiKey(request) {
  const authHeader = request.headers.get("Authorization");
  if (authHeader?.startsWith("Bearer ")) return authHeader.slice(7);
  const apiKeyHeader = request.headers.get("x-api-key");
  if (apiKeyHeader) return apiKeyHeader;
  const googleApiKeyHeader = request.headers.get("x-goog-api-key");
  if (googleApiKeyHeader) return googleApiKeyHeader;
  return request.nextUrl.searchParams?.get("key") || null;
}

async function hasValidApiKey(request) {
  const apiKey = extractApiKey(request);
  if (!apiKey) return false;
  return await validateApiKey(apiKey);
}

async function canAccessPublicLlmApi(request, settings) {
  if (isLocalRequest(request, settings)) return true;
  if (await hasValidCliToken(request)) return true;
  return await hasValidApiKey(request);
}

// Read settings directly from DB to avoid self-fetch deadlock in proxy
async function loadSettings() {
  try {
    return await getSettings();
  } catch {
    return null;
  }
}

export async function requireDashboardIngress(request, settings) {
  const current = settings === undefined ? await loadSettings() : settings;
  if ((isDirectLoopbackPeer(request) || current?.requireLogin === false) && !allowsDashboardHost(request, current)) {
    return invalidDashboardHost();
  }
  if (hasTrustedPeerHeaders(request) && !request.headers.has("x-pr-via-proxy")) return null;
  if (current?.tunnelDashboardAccess !== false) return null;
  return NextResponse.json({ error: "Dashboard access through a tunnel or proxy is disabled" },
    { status: 403, headers: { "Cache-Control": "no-store" } });
}

// An invalid presented cookie never falls back to anonymous admin access.
export async function dashboardRole(request, { requireCredential = false, verifiedSession, settings } = {}) {
  if (await hasValidCliToken(request)) return ADMIN;
  const token = request.cookies.get("auth_token")?.value;
  if (token) {
    const session = verifiedSession === undefined ? await getDashboardAuthSession(token) : verifiedSession;
    return session?.mustChangePassword ? null : session?.role ?? null;
  }
  if (!requireCredential) {
    const current = settings === undefined ? await loadSettings() : settings;
    if (current?.requireLogin === false && allowsDashboardHost(request, current)) return ADMIN;
  }
  return null;
}

function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

function administratorRequired() {
  return NextResponse.json({ error: "Administrator required" }, { status: 403 });
}

function invalidDashboardHost() {
  return NextResponse.json({ error: "Invalid dashboard request host" }, { status: 403, headers: { "Cache-Control": "no-store" } });
}

export async function requireDashboardAdmin(request, options) {
  const settings = await loadSettings();
  if ((isDirectLoopbackPeer(request) || settings?.requireLogin === false) && !allowsDashboardHost(request, settings)) {
    return invalidDashboardHost();
  }
  const role = await dashboardRole(request, { ...options, settings });
  return role === ADMIN ? null : role === VIEWER ? administratorRequired() : unauthorized();
}

export const __test__ = {
  isLocalRequest,
  isPublicLlmApi,
  extractApiKey,
  canAccessPublicLlmApi,
};

export async function proxy(request) {
  const { pathname } = request.nextUrl;

  // Next supplies the normalized pathname. Never let alternate spellings of
  // the API namespace fall through to the unguarded page branch.
  let decodedPath;
  try { decodedPath = decodeURIComponent(pathname); } catch { return unauthorized(); }
  if (process.env.PROXYROUTE_PUBLIC_HOST && request.method !== "GET" &&
      (/^\/api\/(tunnel|cli-tools\/antigravity-mitm)(\/|$)/i.test(decodedPath) ||
        (request.method === "POST" && /^\/api\/settings\/debug-logging\/?$/i.test(decodedPath)))) {
    return NextResponse.json({ error: "Disabled in public API mode" }, { status: 403 });
  }

  const apiPath = llmApiPath(pathname);
  if (apiPath) {
    // Browsers send CORS preflights without credentials. The gateway routes answer
    // OPTIONS with static CORS headers only, so the real request is still keyed.
    if (request.method === "OPTIONS") return NextResponse.next();
    const key = extractApiKey(request);
    if (key) {
      const post = request.method === "POST";
      // Discovery, voice lookup and video polling can contact a provider on GET (or HEAD).
      const read = request.method === "GET" || request.method === "HEAD";
      const upstreamRead = read && (gatewayReadUsesUpstream(apiPath) || gatewayReadUsesUpstream(llmApiPath(decodedPath)));
      if (post || upstreamRead) {
        const { status, retryAfter, windows } = await admitApiKey(key, apiPath, true);
        // Budgeted keys stay able to list models; live discovery is cached per connection.
        if (status === 403 && !post && isModelListPath(apiPath, decodedPath)) return NextResponse.next();
        if (status === 403) return admissionError({ error: "Budgeted keys support chat completions, messages and responses endpoints" }, status);
        if (status === 200) return NextResponse.next();
        if (status === 429) return admissionError({ error: "API key request limit exceeded", windows },
          status, { "Retry-After": String(retryAfter), "Cache-Control": "no-store" });
        if (status === 503) return admissionError({ error: "Quota storage unavailable" }, status);
      } else if (await validateApiKey(key)) return NextResponse.next();
    } else {
      const localPeer = isDirectLoopbackPeer(request);
      // Check the saved base URL only when loopback and environment hosts do not match.
      const settings = localPeer && !allowsDashboardHost(request) ? await loadSettings() : undefined;
      if (await canAccessPublicLlmApi(request, settings)) return NextResponse.next();
      if (localPeer && !allowsDashboardHost(request, settings)) return invalidDashboardHost();
    }
    return admissionError({ error: "API key required for remote API access" }, 401);
  }

  const dashboardApi = /^\/api(?:\/|$)/i.test(decodedPath);
  const dashboardPage = /^\/(?:dashboard|login|callback)(?:\/|$)/i.test(decodedPath);
  let settings;
  if ((dashboardApi && pathname !== "/api/health") || dashboardPage || request.headers.has("next-action")) {
    settings = await loadSettings();
    const denied = await requireDashboardIngress(request, settings);
    if (denied) return denied;
  }
  if (dashboardApi && !pathname.startsWith("/api/")) {
    return await dashboardRole(request) === VIEWER ? administratorRequired() : unauthorized();
  }

  const token = request.cookies.get("auth_token")?.value;
  const session = token ? await getDashboardAuthSession(token) : null;
  let deniedOrigin = null;
  if (dashboardApi && DASHBOARD_WRITE_METHODS.has(request.method) && !IDP_CALLBACK_PATHS.has(pathname) &&
      !allowsDashboardWriteOrigin(request, Boolean(session), settings) && !await hasValidCliToken(request)) {
    deniedOrigin = NextResponse.json({ error: proxyProblem(request) ?? "Invalid dashboard request origin" }, { status: 403 });
  }
  if (session && deniedOrigin) return deniedOrigin;
  if (session?.mustChangePassword) {
    if (pathname === "/api/auth/logout") return NextResponse.next();
    const localSetup = isLocalPasswordSetup(request, settings);
    if (pathname.startsWith("/api/")) {
      if (localSetup && pathname === PASSWORD_SETUP_API && request.method === "POST") return NextResponse.next();
      return NextResponse.json(
        { error: "Change the initial password from a local connection before using the dashboard." },
        { status: 403, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (pathname === PASSWORD_SETUP_PAGE && localSetup && ["GET", "HEAD"].includes(request.method)) {
      return NextResponse.next();
    }
    if (pathname.startsWith("/dashboard") || (pathname === "/login" && localSetup)) {
      return NextResponse.redirect(new URL(localSetup ? PASSWORD_SETUP_PAGE : "/login", request.url));
    }
  }

  // Dashboard API: public entry points are exact paths, never whole subtrees.
  if (pathname.startsWith("/api/")) {
    if (PUBLIC_API_PATHS.has(pathname)) return deniedOrigin ?? NextResponse.next();
    const gatePath = decodedPath.toLowerCase();
    const localOnly = LOCAL_ONLY_PATHS.some(p => gatePath.startsWith(p));
    const requireCredential = ALWAYS_PROTECTED.some(p => gatePath.startsWith(p)) ||
      /^\/api\/keys\/[^/]+\/rotate\/?$/.test(gatePath);
    const role = await dashboardRole(request, { requireCredential, verifiedSession: session, settings });
    if (role === VIEWER && (localOnly || requireCredential || !viewerMayAccess(request))) return administratorRequired();
    if (localOnly && !(await hasValidCliToken(request)) && (!isLocalRequest(request, settings) || !role)) {
      return NextResponse.json({ error: "Local only: CLI token required" }, { status: 403 });
    }
    if (role) return deniedOrigin ?? NextResponse.next();
    return unauthorized();
  }

  // Page rendering only needs GET/HEAD. Server actions must not provide a
  // second write path outside the API routes.
  if (request.method && !["GET", "HEAD"].includes(request.method) &&
      (pathname.startsWith("/dashboard") || request.headers.has("next-action"))) {
    const denied = await requireDashboardAdmin(request);
    if (denied) return denied;
  }

  // Protect all dashboard routes
  if (pathname.startsWith("/dashboard")) {
    const requireLogin = settings?.requireLogin !== false;

    if (pathname === PASSWORD_SETUP_PAGE && (session || !requireLogin)) {
      return NextResponse.redirect(new URL("/dashboard", request.url));
    }
    if (await hasValidCliToken(request) || (token ? session : !requireLogin)) return NextResponse.next();

    return NextResponse.redirect(new URL("/login", request.url));
  }

  // Redirect / to /dashboard if logged in, or /dashboard if it's the root
  if (pathname === "/") {
    return NextResponse.redirect(new URL("/dashboard", request.url));
  }

  return NextResponse.next();
}
