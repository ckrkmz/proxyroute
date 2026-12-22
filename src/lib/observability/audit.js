import { isIP } from "node:net";
import {
  completeAuditEntry, createAuditRow, getSettings, insertAuditEntry,
} from "@/lib/db/index.js";
import { hasTrustedPeerHeaders } from "../auth/trustedPeer.js";
import { redactLogValue } from "./logPrivacy.js";
import { streamAuditEntry } from "./auditStream.js";

const emailPattern = /^[^\s@\p{C}]{1,64}@[^\s@\p{C}]{1,255}$/u;
const identifier = value => typeof value === "string" && value.trim()
  ? value.trim().replace(/\p{C}/gu, "").slice(0, 255) || null : null;

// samlSubject is the JSON tuple built by samlAuthentication: [issuer, kind, value, ...].
function samlSubject(value) {
  try { return JSON.parse(value)[2]; } catch { return value; }
}

// SSO identities are recorded in full: an administrator must be able to tell who acted.
// The email is a label the identity provider may let users edit; actorId is the stable subject.
export function sessionActor(claims) {
  if (!claims) return { actor: "anonymous", actorId: null, actorRole: "anonymous" };
  const kind = claims.oidc ? "oidc" : claims.saml ? "saml" : "password";
  if (kind === "password") return { actor: "password-admin", actorId: null, actorRole: claims.role };
  const email = identifier(claims.oidcEmail ?? claims.samlEmail);
  const actorId = identifier(kind === "oidc" ? claims.oidcSub : samlSubject(claims.samlSubject));
  const name = !email || !emailPattern.test(email) ? actorId ?? "unidentified"
    : claims.oidcEmailVerified === false ? email + " (unverified)" : email;
  return { actor: kind + ":" + name, actorId, actorRole: claims.role };
}

// Capture identity before password changes, imports and revocations invalidate the cookie.
export async function auditActor(request) {
  try {
    const { hasValidCliToken } = await import("../../dashboardGuard.js");
    if (request?.headers && await hasValidCliToken(request)) return { actor: "cli", actorId: null, actorRole: "admin" };
    const token = request?.cookies?.get("auth_token")?.value;
    if (token) {
      const { getDashboardAuthSession } = await import("../auth/dashboardSession.js");
      return sessionActor(await getDashboardAuthSession(token));
    }
    if (request && (await getSettings()).requireLogin === false)
      return { actor: "open-dashboard", actorId: null, actorRole: "admin" };
  } catch { console.warn("[audit] Could not resolve actor"); }
  return sessionActor(null);
}

// The verified TCP peer, plus the client resolved through trusted proxies when it differs.
function addresses(request) {
  if (!request?.headers || !hasTrustedPeerHeaders(request)) return {};
  const [peer, client] = ["x-pr-socket-ip", "x-pr-real-ip"].map(name => {
    const value = request.headers.get(name);
    return value && isIP(value) ? value : null;
  });
  return { ip: peer, ...(client && client !== peer && { clientIp: client }) };
}

// No free-form message, request payload, header dump or setting value enters this API.
export async function auditRow(request, action, { identity, target = null, name, fields, count, result = "success" } = {}) {
  const { actor, actorId = null, actorRole } = identity ?? await auditActor(request);
  const { ip = null, clientIp } = addresses(request);
  const detail = fields ? { fields: fields.slice(0, 128).map(k =>
    /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(k) ? redactLogValue(k) : "[REDACTED]") } : {};
  if (action === "key.connections" && Number.isSafeInteger(count) && count >= 0) detail.count = count;
  // Only for names restricted to identifier characters, where the ID alone is meaningless after deletion.
  if (typeof name === "string" && /^[\w.-]{1,128}$/.test(name)) detail.name = redactLogValue(name);
  if (clientIp) detail.clientIp = clientIp;
  return createAuditRow({ actorRole, actor, actorId, action, target: target && redactLogValue(String(target)).slice(0, 512), result, ip, detail });
}

// One open entry per request. It is stored as "started" before the operation runs, so a
// crash or a failed completion leaves evidence instead of a silent gap.
const entries = new WeakMap();

export async function beginAudit(request, action, options = {}) {
  const identity = options.identity ?? await auditActor(request);
  const row = await auditRow(request, action, { ...options, identity, result: "started" });
  const entry = { id: await insertAuditEntry(row), action, identity, timestamp: row.timestamp, options, open: true };
  if (request) entries.set(request, entry);
  return entry;
}

// For shared steps such as issuing a session, which can run inside an audited route.
export async function ensureAudit(request, action, options) {
  if (!entries.has(request)) await beginAudit(request, action, options);
}

// Handlers describe what they changed without deciding the result.
export function describeAudit(request, options) {
  const entry = request && entries.get(request);
  if (entry?.open) Object.assign(entry.options, options);
}

async function complete(entry, request, action, options) {
  entry.open = false;
  const row = await auditRow(request, action, { ...entry.options, ...options, identity: options?.identity ?? entry.identity });
  row.timestamp = entry.timestamp;
  streamAuditEntry(row);
  await completeAuditEntry(entry.id, row);
}

// The operation has already run when this is called: a storage error is reported, not thrown.
export async function audit(request, action, options = {}) {
  try {
    const entry = request && entries.get(request);
    if (entry?.open) return await complete(entry, request, action, options);
    const row = await auditRow(request, action, { ...options, identity: options.identity ?? entry?.identity });
    streamAuditEntry(row);
    await insertAuditEntry(row);
  } catch { console.warn("[audit] Event could not be recorded:", action); }
}

export async function finishAudit(entry, request, result) {
  if (!entry.open) return;
  try { await complete(entry, request, entry.action, { result }); }
  catch { console.warn("[audit] Event could not be recorded:", entry.action); }
}
