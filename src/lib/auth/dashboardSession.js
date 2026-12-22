import { SignJWT, jwtVerify } from "jose";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";
import { ensureAudit, sessionActor } from "@/lib/observability/audit";
import { getDashboardSessionPolicy } from "./dashboardSessionPolicy.js";
import { isLiveSession, registerSession, removeSession, touchSession } from "./dashboardSessionStore.js";

import { ADMIN, VIEWER, sessionEpoch } from "./dashboardRoles.js";
import { matchesDashboardPassword, usesDefaultPassword } from "./dashboardPassword.js";
import { dashboardCookieTransport } from "./cookieTransport.js";
import startupConfig from "../../../startup-config.cjs";

export { shouldUseSecureCookie } from "./cookieTransport.js";

export const DASHBOARD_REAUTH_COOKIE = "pr_dashboard_reauth";
const REAUTH_AUDIENCE = "proxyroute:dashboard-reauth";
const REAUTH_FLOW_AUDIENCE = "proxyroute:dashboard-reauth-flow";
const nowSec = () => Math.floor(Date.now() / 1000);

function loadJwtSecret() {
  if (startupConfig.hasConfiguredJwtSecret(process.env.JWT_SECRET)) return process.env.JWT_SECRET;
  const file = path.join(DATA_DIR, "jwt-secret");
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {}
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  const generated = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, generated, { mode: 0o600 });
  return generated;
}

const SECRET = new TextEncoder().encode(loadJwtSecret());

export async function createDashboardAuthToken(claims, settings = null, policy = getDashboardSessionPolicy()) {
  if (![ADMIN, VIEWER].includes(claims?.role)) throw new Error("Invalid dashboard role");
  const now = nowSec();
  const id = crypto.randomUUID();
  // Password sign-in has verified the configured MFA factor, if any. An IdP login
  // can be silent, so it must supply its own verified authentication time.
  const authTime = claims.oidc || claims.saml ? claims.authTime ?? null : now;
  const token = await new SignJWT({ ...claims, authTime, authenticated: true, sessionEpoch: sessionEpoch(settings ?? await getSettings()) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(now)
    .setJti(id)
    .setExpirationTime(now + policy.absoluteSeconds)
    .sign(SECRET);
  await registerSession(id, now, policy);
  return token;
}

export async function verifyDashboardAuthToken(token) {
  const session = await getDashboardAuthSession(token);
  return Boolean(session && !session.mustChangePassword);
}

const PROVIDER_CALLBACK_AUDIENCE = "proxyroute:provider-oauth-callback";

function providerCallbackBinding(request, { provider, state, redirectUri, codeVerifier }) {
  return crypto.createHash("sha256").update(JSON.stringify([
    provider, state, redirectUri, codeVerifier, request.cookies?.get("auth_token")?.value,
  ])).digest("base64url");
}

export function createProviderCallbackProof(request, flow) {
  return new SignJWT({ binding: providerCallbackBinding(request, flow) })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(PROVIDER_CALLBACK_AUDIENCE)
    .setExpirationTime("10m")
    .sign(SECRET);
}

export async function verifyProviderCallbackProof(request, proof, flow) {
  if (typeof proof !== "string" || typeof flow.state !== "string" || !flow.state) return false;
  try {
    const { payload } = await jwtVerify(proof, SECRET, {
      algorithms: ["HS256"], audience: PROVIDER_CALLBACK_AUDIENCE, requiredClaims: ["exp"],
    });
    return payload.binding === providerCallbackBinding(request, flow);
  } catch {
    return false;
  }
}

export async function getDashboardAuthSession(token) {
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, SECRET, { algorithms: ["HS256"], requiredClaims: ["exp", "iat", "jti"] });
    if (payload.authenticated !== true || ![ADMIN, VIEWER].includes(payload.role)) return null;
    const settings = await getSettings();
    if (payload.sessionEpoch !== sessionEpoch(settings)) return null;
    if (payload.role === ADMIN && !payload.oidc && !payload.saml) {
      // Cookies issued by older versions using the default were unrestricted.
      // Require a fresh local login to obtain a password setup session.
      if ((payload.mustChangePassword === true) !== await usesDefaultPassword(settings)) return null;
      if (payload.mustChangePassword && payload.passwordSetup !== true) return null;
    }
    return await isLiveSession(payload.jti, nowSec(), getDashboardSessionPolicy()) ? payload : null;
  } catch {
    return null;
  }
}

export async function setDashboardAuthCookie(cookieStore, request, claims, settings) {
  const policy = getDashboardSessionPolicy();
  const options = dashboardCookieOptions(request, policy.absoluteSeconds);
  const previous = cookieStore.get("auth_token")?.value;
  // No session without a record of who received it. The sign-in route stores the outcome.
  await ensureAudit(request, "login", { identity: sessionActor(claims) });
  const token = await createDashboardAuthToken(claims, settings, policy);
  if (previous) await revokeDashboardAuthToken(previous);
  cookieStore.set("auth_token", token, options);
  cookieStore.delete(DASHBOARD_REAUTH_COOKIE);
}

export function clearDashboardAuthCookie(cookieStore) {
  cookieStore.delete("auth_token");
  cookieStore.delete(DASHBOARD_REAUTH_COOKIE);
}

// Sign out this one session server-side, so a copied cookie stops working too.
export async function revokeDashboardAuthToken(token) {
  if (!token) return false;
  let payload;
  try {
    ({ payload } = await jwtVerify(token, SECRET, { algorithms: ["HS256"], requiredClaims: ["exp", "jti"] }));
  } catch {
    return false;
  }
  return payload.authenticated === true && await removeSession(payload.jti);
}

export function dashboardCookieOptions(request, maxAge, extra = {}) {
  const transport = dashboardCookieTransport(request);
  if (!transport) throw new Error("Dashboard sign-in requires HTTPS or a direct localhost connection.");
  return { httpOnly: true, secure: transport === "https", sameSite: "lax", path: "/", maxAge, ...extra };
}

export function touchDashboardAuthSession(session) {
  return touchSession(session.jti, nowSec(), getDashboardSessionPolicy());
}

export function freshAuthenticationTime(value, since = nowSec() - getDashboardSessionPolicy().reauthSeconds + 1) {
  const now = nowSec();
  return Number.isSafeInteger(value) && value >= since && value <= now + 5;
}

function signedReauth(payload, audience, now, seconds) {
  return new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).setAudience(audience)
    .setIssuedAt(now).setExpirationTime(now + seconds).sign(SECRET);
}

async function readReauth(token, audience) {
  if (!token) return null;
  try {
    return (await jwtVerify(token, SECRET, { algorithms: ["HS256"], audience, requiredClaims: ["exp", "iat"] })).payload;
  } catch { return null; }
}

export async function hasFreshDashboardAuth(request, session) {
  if (freshAuthenticationTime(session.authTime)) return true;
  const proof = await readReauth(request.cookies?.get(DASHBOARD_REAUTH_COOKIE)?.value, REAUTH_AUDIENCE);
  return proof?.sid === session.jti && freshAuthenticationTime(proof.authTime);
}

export async function setDashboardReauthCookie(cookieStore, request, sid, authTime = nowSec()) {
  const seconds = getDashboardSessionPolicy().reauthSeconds;
  const options = dashboardCookieOptions(request, seconds);
  await ensureAudit(request, "session.reauth");
  const proof = await signedReauth({ sid, authTime }, REAUTH_AUDIENCE, nowSec(), seconds);
  cookieStore.set(DASHBOARD_REAUTH_COOKIE, proof, options);
}

export const DASHBOARD_REAUTH_FLOW_SECONDS = 600;
export const DASHBOARD_REAUTH_FLOW_COOKIE = "pr_dashboard_reauth_flow";

export function createDashboardReauthFlow(session, method, state) {
  const subject = method === "oidc" && session.oidc ? session.oidcSub : method === "saml" && session.saml ? session.samlSubject : null;
  if (!subject) throw new Error("This SSO session has no subject. Sign in again.");
  return signedReauth({ sid: session.jti, epoch: session.sessionEpoch, method, state, subject },
    REAUTH_FLOW_AUDIENCE, nowSec(), DASHBOARD_REAUTH_FLOW_SECONDS);
}

export async function completeDashboardReauthFlow({ token, method, state, subject, role, authTime, settings }) {
  const flow = await readReauth(token, REAUTH_FLOW_AUDIENCE);
  if (!flow || flow.method !== method || flow.state !== state || !subject || flow.subject !== subject ||
      role !== ADMIN || flow.epoch !== sessionEpoch(settings) ||
      !freshAuthenticationTime(authTime, Math.max(flow.iat - 5, nowSec() - getDashboardSessionPolicy().reauthSeconds + 1)) ||
      !await touchSession(flow.sid, nowSec(), getDashboardSessionPolicy())) return null;
  return flow.sid;
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  return matchesDashboardPassword(password, await getSettings());
}
