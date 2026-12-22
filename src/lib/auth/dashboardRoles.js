export const ADMIN = "admin";
export const VIEWER = "viewer";

export function sessionEpoch(settings) {
  const value = settings.sessionEpoch === undefined ? 0 : settings.sessionEpoch;
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("Invalid session epoch");
  return value;
}

export function nextSessionEpoch(settings) {
  return sessionEpoch({ sessionEpoch: sessionEpoch(settings) + 1 });
}

export function normalizeRoleList(values, emails = false) {
  if (!Array.isArray(values) || values.some(value => typeof value !== "string")) return null;
  return [...new Set(values.map(value => emails ? value.trim().toLowerCase() : value.trim()).filter(Boolean))];
}

export const SSO_RESTRICTED = "restricted";
export const SSO_ANYONE = "anyone";
export const SSO_ACCESS_DENIED = "sso_access_denied";

const emailPattern = /^[^@\s]+@[^@\s]+$/;
const domainPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;

export function normalizeEmailList(values) {
  const list = normalizeRoleList(values, true);
  return list?.every(value => emailPattern.test(value)) ? list : null;
}

// "@Example.org" and "example.org" name the same domain. Subdomains are separate entries.
export function normalizeDomainList(values) {
  const list = normalizeRoleList(values, true)?.map(value => value.replace(/^@/, ""));
  return list?.every(value => domainPattern.test(value)) ? [...new Set(list)] : null;
}

// Returns null when the identity provider authenticated someone who has no access here.
// Callers must pass only a verified email address.
export function ssoRole(settings, email, groups) {
  const address = typeof email === "string" ? email.trim().toLowerCase() : "";
  const memberships = normalizeRoleList(typeof groups === "string" ? [groups] : groups) || [];
  const matches = (emails, names) => (address && (normalizeRoleList(emails, true) || []).includes(address)) ||
    (normalizeRoleList(names) || []).some(group => memberships.includes(group));

  if (matches(settings.ssoAdminEmails, settings.ssoAdminGroups)) return ADMIN;
  if (settings.ssoAccess === SSO_ANYONE) return VIEWER;
  if (matches(settings.ssoAllowedEmails, settings.ssoAllowedGroups)) return VIEWER;
  const domain = emailPattern.test(address) ? address.split("@")[1] : "";
  return domain && (normalizeDomainList(settings.ssoAllowedDomains) || []).includes(domain) ? VIEWER : null;
}
