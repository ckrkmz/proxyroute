import { InMemoryCacheProvider, SAML } from "@node-saml/node-saml";
import { getSettings } from "../db/repos/settingsRepo.js";
import { dashboardCookieTransport } from "./cookieTransport.js";

export const SAML_STATE_COOKIE = "saml_state";
export const SAML_ACS_PATH = "/api/auth/saml/acs";
const STATE_MAX_AGE = 10 * 60;
const cacheOptions = { keyExpirationPeriodMs: STATE_MAX_AGE * 1000 };
const requestCacheKey = Symbol.for("proxyroute.samlRequestCache");

function requestCache() {
  // Route handlers can be bundled separately within the same server process.
  return (globalThis[requestCacheKey] ??= new InMemoryCacheProvider(cacheOptions));
}

export function samlStateCookieOptions(request) {
  const secure = dashboardCookieTransport(request) === "https";
  return { httpOnly: true, secure, sameSite: secure ? "none" : "lax", path: SAML_ACS_PATH, maxAge: STATE_MAX_AGE };
}

/**
 * Formats a raw Base64 string or unformatted X.509 certificate into standard PEM format.
 * @param {string} certStr
 * @returns {string}
 */
export function formatX509Certificate(certStr) {
  if (!certStr || typeof certStr !== "string") return "";
  const clean = certStr
    .replace(/-----BEGIN CERTIFICATE-----/gi, "")
    .replace(/-----END CERTIFICATE-----/gi, "")
    .replace(/[^A-Za-z0-9+/=]/g, "");

  if (!clean) return "";

  const lines = clean.match(/.{1,64}/g) || [];
  return `-----BEGIN CERTIFICATE-----\n${lines.join("\n")}\n-----END CERTIFICATE-----`;
}

/**
 * Checks whether SAML configuration has essential parameters (entryPoint & cert).
 * @param {object} settings
 * @returns {boolean}
 */
export function isSamlConfigured(settings) {
  return Boolean(settings?.samlEntryPoint && settings?.samlCert);
}

/**
 * Fetches settings and returns runtime status + settings.
 * @returns {Promise<{ configured: boolean, settings: object }>}
 */
export async function getSamlRuntimeConfig() {
  const settings = await getSettings();
  return {
    configured: isSamlConfigured(settings),
    settings,
  };
}

/**
 * Creates a configured `@node-saml/node-saml` SAML instance with security defaults.
 * @param {object} settings
 * @param {string} origin
 * @returns {SAML}
 */
const DUMMY_FALLBACK_CERT =
  "-----BEGIN CERTIFICATE-----\nMIIC...DUMMY...\n-----END CERTIFICATE-----";

function trimTrailingSlashes(str) {
  return (str || "").replace(/\/+$/, "");
}

/**
 * Resolves the public Base URL / Origin for SAML requests.
 * Respects settings.baseUrl, process.env.BASE_URL, x-forwarded-proto, and x-forwarded-host.
 * @param {Request} request
 * @param {object} settings
 * @returns {string}
 */
export function getSamlBaseUrl(request, settings) {
  const configuredBaseUrl =
    (settings?.baseUrl || "").trim() ||
    process.env.BASE_URL ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    "";

  if (configuredBaseUrl) {
    return trimTrailingSlashes(configuredBaseUrl);
  }

  if (request) {
    const forwardedProto = request?.headers?.get?.("x-forwarded-proto") || "";
    const forwardedHost = request?.headers?.get?.("x-forwarded-host") || "";
    const host = forwardedHost || request?.headers?.get?.("host") || "";
    if (host) {
      const protocol = (forwardedProto || new URL(request.url).protocol || "http:").replace(/:$/, "");
      return `${protocol}://${host}`.replace(/\/+$/, "");
    }
    if (request.url) {
      return trimTrailingSlashes(new URL(request.url).origin);
    }
  }

  return "http://localhost:20128";
}

export function createSamlInstance(settings, origin, cacheProvider = requestCache(), forceAuthn = false) {
  const cert = formatX509Certificate(settings?.samlCert || "") || DUMMY_FALLBACK_CERT;
  const callbackUrl = `${origin}${SAML_ACS_PATH}`;
  return new SAML({
    entryPoint: settings?.samlEntryPoint || "https://example.com/sso",
    issuer: settings?.samlIssuer || "urn:proxyroute:sp",
    idpCert: cert,
    cert: cert,
    callbackUrl: callbackUrl,
    acceptedClockSkewMs: 60000,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: true,
    forceAuthn,
    validateInResponseTo: "always",
    requestIdExpirationPeriodMs: cacheOptions.keyExpirationPeriodMs,
    cacheProvider,
  });
}

/**
 * Builds SAML AuthnRequest redirect URL and returns { authorizeUrl, requestId }.
 * @param {Request} request
 * @param {object} settings
 * @returns {Promise<{ authorizeUrl: string, requestId: string }>}
 */
export async function buildSamlAuthorizeUrl(request, settings, forceAuthn = false) {
  const origin = getSamlBaseUrl(request, settings);
  const samlInstance = createSamlInstance(settings, origin, requestCache(), forceAuthn);

  const xml = await samlInstance.generateAuthorizeRequestAsync(false, false);
  const match = xml.match(/ID="([^"]+)"/);
  const requestId = match ? match[1] : "";
  if (!requestId) throw new Error("SAML request ID missing");

  const authorizeUrl = await samlInstance._requestToUrlAsync(xml, null, "authorize", {});

  return { authorizeUrl, requestId };
}

export function samlAuthentication(profile, settings) {
  const assertion = profile?.getAssertion?.()?.Assertion;
  const issuer = assertion?.Issuer?.[0]?._;
  const nameId = assertion?.Subject?.[0]?.NameID?.[0];
  const statements = assertion?.AuthnStatement;
  const instant = statements?.length === 1 ? statements[0]?.$?.AuthnInstant : null;
  const format = nameId?.$?.Format;
  const email = samlRoleAttributes(profile, settings).email;
  let subject = null;
  if (typeof issuer === "string" && issuer) {
    if (typeof nameId?._ === "string" && nameId._ && format !== "urn:oasis:names:tc:SAML:2.0:nameid-format:transient") {
      subject = JSON.stringify([issuer, "nameId", nameId._, format, nameId.$?.NameQualifier, nameId.$?.SPNameQualifier]);
    } else if (typeof email === "string" && /^[^@\s]+@[^@\s]+$/.test(email.trim())) {
      // Some IdPs issue a different transient NameID for every assertion.
      // Use their signed email attribute, never a display-name or NameID fallback.
      subject = JSON.stringify([issuer, "email", email.trim().toLowerCase()]);
    }
  }
  return {
    subject,
    authTime: instant ? Math.floor(Date.parse(instant) / 1000) : null,
  };
}

/**
 * Validates SAML POST response from IdP ACS callback and returns user profile.
 * @param {Request} request
 * @param {object} body - Parsed form body or object containing SAMLResponse
 * @param {string} expectedRequestId - Request ID stored in saml_state cookie
 * @param {object} settings
 * @returns {Promise<object>}
 */
export async function validateSamlResponse(request, body, expectedRequestId, settings) {
  if (!settings?.samlCert) {
    throw new Error("IdP X.509 Certificate (samlCert) is missing or not configured");
  }

  const container = typeof body === "object" && body !== null ? body : { SAMLResponse: body };
  const rawSamlResponse = container.SAMLResponse;
  if (typeof rawSamlResponse !== "string" || !rawSamlResponse) {
    throw new Error("Missing SAMLResponse parameter in assertion POST body");
  }
  if (typeof expectedRequestId !== "string" || !/^_[0-9a-f]{40}$/.test(expectedRequestId)) {
    throw new Error("Missing or invalid SAML request ID");
  }

  // Consume the issued ID once. This validator can only answer that browser's
  // request ID, even if another login is pending for the same IdP.
  const issuedAt = await requestCache().consumeAsync(expectedRequestId);
  if (!issuedAt) throw new Error("SAML request ID is unknown, expired or already used");
  const cache = new InMemoryCacheProvider(cacheOptions);
  await cache.saveAsync(expectedRequestId, issuedAt);
  const samlInstance = createSamlInstance(settings, getSamlBaseUrl(request, settings), cache);
  const result = await samlInstance.validatePostResponseAsync({ SAMLResponse: rawSamlResponse });
  if (result?.loggedOut || result?.profile?.inResponseTo !== expectedRequestId) {
    throw new Error("SAML InResponseTo mismatch");
  }
  return result.profile;
}

/**
 * Generates standard SP XML Metadata.
 * @param {string} origin
 * @param {object} settings
 * @returns {string}
 */
export function generateSamlMetadata(origin, settings) {
  const samlInstance = createSamlInstance(settings, origin);
  return samlInstance.generateServiceProviderMetadata();
}

/**
 * Extracts email claim from SAML profile assertion.
 * @param {object} profile
 * @param {object} settings
 * @returns {string}
 */
// Only attributes asserted as email qualify for elevation; display-name fallbacks
// such as an arbitrary NameID or UPN are not evidence of an email address.
export function samlRoleAttributes(profile, settings) {
  const pick = key => profile?.[key] ?? profile?.attributes?.[key];
  const emailValue = [settings.samlAttributeEmail, "email", "emailAddress", "mail",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress"].filter(Boolean).map(pick).find(Boolean);
  return {
    email: Array.isArray(emailValue) ? emailValue[0] : emailValue,
    groups: pick(settings.samlAttributeGroups || "groups") ??
      pick("http://schemas.microsoft.com/ws/2008/06/identity/claims/groups"),
  };
}

export function pickSamlEmail(profile = {}, settings = {}) {
  if (!profile) return "";

  // 1. Configured custom attribute
  const customAttr = settings.samlAttributeEmail;
  if (customAttr && profile[customAttr]) {
    const val = profile[customAttr];
    return Array.isArray(val) ? val[0] : String(val);
  }

  // 2. Common email claims
  const emailKeys = [
    "email",
    "emailAddress",
    "mail",
    "nameID",
    "nameId",
    "upn",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/nameidentifier",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn",
  ];

  for (const key of emailKeys) {
    if (profile[key]) {
      const val = profile[key];
      return Array.isArray(val) ? val[0] : String(val);
    }
  }

  // 3. Fallback: check attributes object if present
  if (profile.attributes) {
    for (const key of emailKeys) {
      if (profile.attributes[key]) {
        const val = profile.attributes[key];
        return Array.isArray(val) ? val[0] : String(val);
      }
    }
  }

  return "";
}

/**
 * Extracts display name claim from SAML profile assertion.
 * @param {object} profile
 * @param {object} settings
 * @returns {string}
 */
export function pickSamlDisplayName(profile = {}, settings = {}) {
  if (!profile) return "";

  // 1. Configured custom attribute
  const customAttr = settings.samlAttributeName;
  if (customAttr && profile[customAttr]) {
    const val = profile[customAttr];
    return Array.isArray(val) ? val[0] : String(val);
  }

  // 2. Common name claims
  const nameKeys = [
    "displayName",
    "name",
    "cn",
    "commonName",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name",
    "http://schemas.xmlsoap.org/ws/2005/05/identity/claims/givenname",
  ];

  for (const key of nameKeys) {
    if (profile[key]) {
      const val = profile[key];
      return Array.isArray(val) ? val[0] : String(val);
    }
  }

  // 3. Combined givenName + surname
  if (profile.givenName || profile.sn || profile.surname) {
    const given = profile.givenName || "";
    const surname = profile.sn || profile.surname || "";
    const combined = `${given} ${surname}`.trim();
    if (combined) return combined;
  }

  // 4. Fallback to email
  return pickSamlEmail(profile, settings);
}
