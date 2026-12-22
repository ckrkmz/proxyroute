import crypto from "node:crypto";
import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";
import { getSettings } from "@/lib/localDb";
import { activeSsoType } from "./activeSsoType.js";
import {
  assertNoAlwaysBlockedAddressResolved,
  assertPublicUrlResolved,
  getPublicDispatcher,
  getReservedOnlyDispatcher,
} from "@/shared/utils/ssrfGuard.js";

export const OIDC_COOKIE_NAMES = {
  state: "oidc_state",
  nonce: "oidc_nonce",
  verifier: "oidc_code_verifier",
};

const DEFAULT_SCOPES = "openid profile email";
const DEFAULT_LOGIN_LABEL = "Sign in with OIDC";

function trimTrailingSlashes(value) {
  return (value || "").trim().replace(/\/+$/, "");
}

function normalizeScopes(value) {
  return (value || DEFAULT_SCOPES).trim() || DEFAULT_SCOPES;
}

export function getPublicOrigin(request) {
  const configuredBaseUrl =
    process.env.BASE_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    "";

  if (configuredBaseUrl) {
    return trimTrailingSlashes(configuredBaseUrl);
  }

  const forwardedProto = request?.headers?.get?.("x-forwarded-proto") || "";
  const forwardedHost = request?.headers?.get?.("x-forwarded-host") || "";
  const host = forwardedHost || request?.headers?.get?.("host") || "";
  if (host) {
    const protocol = (forwardedProto || new URL(request.url).protocol || "http:").replace(/:$/, "");
    return `${protocol}://${host}`.replace(/\/+$/, "");
  }

  return trimTrailingSlashes(new URL(request.url).origin);
}

export function isOidcConfigured(settings) {
  return !!(
    trimTrailingSlashes(settings?.oidcIssuerUrl) &&
    (settings?.oidcClientId || "").trim() &&
    (settings?.oidcClientSecret || "").trim()
  );
}

export async function getOidcRuntimeConfig() {
  const settings = await getSettings();
  if (activeSsoType(settings) !== "oidc" || !isOidcConfigured(settings)) return null;

  const issuerUrl = trimTrailingSlashes(settings.oidcIssuerUrl);
  return {
    issuerUrl,
    sessionEpoch: settings.sessionEpoch,
    ssoAdminEmails: settings.ssoAdminEmails,
    ssoAdminGroups: settings.ssoAdminGroups,
    ssoAccess: settings.ssoAccess,
    ssoAllowedEmails: settings.ssoAllowedEmails,
    ssoAllowedDomains: settings.ssoAllowedDomains,
    ssoAllowedGroups: settings.ssoAllowedGroups,
    clientId: settings.oidcClientId.trim(),
    clientSecret: settings.oidcClientSecret.trim(),
    scopes: normalizeScopes(settings.oidcScopes),
    loginLabel: (settings.oidcLoginLabel || DEFAULT_LOGIN_LABEL).trim() || DEFAULT_LOGIN_LABEL,
  };
}

function normalizeOidcHost(host) {
  return host.toLowerCase().replace(/\.+$/, "");
}

function isOidcHostAllowlisted(host) {
  return (process.env.OIDC_ALLOWED_HOSTS || "").split(",").some((entry) => {
    const name = entry.trim().replace(/^(\[[^\]]+\]|[^:]+):\d+$/, "$1");
    return normalizeOidcHost(name) === host;
  });
}

export async function assertOidcUrlAllowed(rawUrl) {
  let url;
  try {
    if ((typeof rawUrl !== "string" || !rawUrl.trim()) && !(rawUrl instanceof URL)) {
      throw new Error();
    }
    url = new URL(rawUrl);
  } catch {
    throw new Error("OIDC URL is missing or invalid");
  }

  const host = normalizeOidcHost(url.hostname);
  const allowlisted = isOidcHostAllowlisted(host);

  try {
    if (url.username || url.password || !host) throw new Error();
    if (allowlisted && (url.protocol === "http:" || url.protocol === "https:")) {
      await assertNoAlwaysBlockedAddressResolved(url);
    } else {
      if (url.protocol !== "https:") throw new Error();
      await assertPublicUrlResolved(url, { requireResolution: true });
    }
  } catch {
    throw new Error(`OIDC URL not allowed: ${host} — add it to OIDC_ALLOWED_HOSTS for an internal IdP`);
  }
  return url;
}

async function fetchOidc(url, init) {
  let res;
  try {
    // The guarded dispatcher re-checks the DNS answer used for the socket (no
    // rebinding) and skips the app's fetch wrapper, so TLS is always verified.
    const dispatcher = isOidcHostAllowlisted(normalizeOidcHost(url.hostname))
      ? getReservedOnlyDispatcher()
      : getPublicDispatcher();
    res = await fetch(url.href, { ...init, redirect: "manual", strictTls: true, dispatcher });
  } catch {
    throw new Error("Failed to reach OIDC endpoint");
  }
  if (res.status >= 300 && res.status < 400) {
    throw new Error("OIDC endpoint redirected; redirects are not allowed");
  }
  return res;
}

export async function fetchOidcDiscovery(issuerUrl) {
  const url = await assertOidcUrlAllowed(issuerUrl);
  if (url.search || url.hash) throw new Error("OIDC issuer URL cannot contain a query or fragment");
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/.well-known/openid-configuration`;
  const res = await fetchOidc(url, { cache: "no-store" });
  if (!res.ok) {
    throw new Error(`Failed to load OIDC discovery document (${res.status})`);
  }
  const discovery = await res.json().catch(() => null);
  if (!discovery || typeof discovery !== "object" || Array.isArray(discovery)) {
    throw new Error("OIDC discovery response is not a valid document");
  }
  return discovery;
}

export function createPkcePair() {
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  return { verifier, challenge };
}

export function createOidcState() {
  return crypto.randomBytes(16).toString("base64url");
}

export function createOidcNonce() {
  return crypto.randomBytes(16).toString("base64url");
}

export function buildOidcAuthorizationUrl({
  authorizationEndpoint,
  clientId,
  redirectUri,
  scopes = DEFAULT_SCOPES,
  state,
  nonce,
  codeChallenge,
  forceReauth = false,
}) {
  const url = new URL(authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", normalizeScopes(scopes));
  url.searchParams.set("state", state);
  url.searchParams.set("nonce", nonce);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  if (forceReauth) {
    url.searchParams.set("prompt", "login");
    url.searchParams.set("max_age", "0");
  }
  return url.toString();
}

function postOidcToken(url, body) {
  return fetchOidc(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
}

export async function exchangeOidcCode({
  tokenEndpoint,
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
}) {
  const url = await assertOidcUrlAllowed(tokenEndpoint);
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });

  if (clientSecret) {
    body.set("client_secret", clientSecret);
  }

  const res = await postOidcToken(url, body);
  if (!res.ok) {
    throw new Error(`OIDC token exchange failed (${res.status})`);
  }
  return await res.json().catch(() => {
    throw new Error("OIDC token endpoint returned invalid JSON");
  });
}

export async function probeOidcClientSecret({
  tokenEndpoint,
  clientId,
  clientSecret,
  redirectUri,
}) {
  const url = await assertOidcUrlAllowed(tokenEndpoint);
  if (!clientSecret) {
    return {
      tested: false,
      valid: null,
      message: "No client secret was provided, so secret validation was skipped.",
    };
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    client_secret: clientSecret,
    code: "__oidc_test_invalid_code__",
    redirect_uri: redirectUri,
    code_verifier: "__oidc_test_invalid_verifier__",
  });

  const res = await postOidcToken(url, body);

  const data = await res.json().catch(() => ({}));
  const error = typeof data?.error === "string" ? data.error.toLowerCase() : "";
  const errorDescription = typeof data?.error_description === "string" ? data.error_description : error;

  if (res.ok) {
    return {
      tested: true,
      valid: true,
      message: "Client secret was accepted by the token endpoint.",
    };
  }

  if (error === "invalid_client" || error === "unauthorized_client" || /client.*(invalid|failed|mismatch)/i.test(errorDescription)) {
    return {
      tested: true,
      valid: false,
      message: "Client secret is not valid.",
    };
  }

  if (error === "invalid_grant" || error === "invalid_code" || /grant|code/i.test(errorDescription)) {
    return {
      tested: true,
      valid: true,
      message: "Client secret was accepted; the token exchange failed only because the test authorization code is invalid.",
    };
  }

  return {
    tested: true,
    valid: null,
    message: `Token endpoint responded with ${res.status}`,
  };
}

export async function verifyOidcIdToken({
  idToken,
  issuer,
  audience,
  jwksUri,
  nonce,
}) {
  const jwksUrl = await assertOidcUrlAllowed(jwksUri);
  const jwks = createRemoteJWKSet(jwksUrl, {
    [customFetch]: (_url, init) => fetchOidc(jwksUrl, init),
  });
  const { payload } = await jwtVerify(idToken, jwks, {
    issuer,
    audience,
    requiredClaims: ["exp", "iat", "sub"],
  });
  if (typeof nonce !== "string" || !nonce || payload.nonce !== nonce) throw new Error("Invalid OIDC nonce");
  if (typeof payload.sub !== "string" || !payload.sub) throw new Error("Invalid OIDC subject");
  return payload;
}

export function pickOidcDisplayName(payload = {}) {
  return payload.preferred_username || payload.email || payload.name || payload.given_name || payload.sub || "OIDC user";
}

export function pickOidcEmail(payload = {}) {
  return payload.email || "";
}
