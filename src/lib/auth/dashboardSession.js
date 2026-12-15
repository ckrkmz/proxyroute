import { SignJWT, jwtVerify } from "jose";
import bcrypt from "bcryptjs";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR } from "@/lib/dataDir";
import { getSettings } from "@/lib/localDb";
import { isDashboardSessionRevoked, revokeDashboardSessionId } from "@/lib/db/repos/revokedSessionsRepo.js";

import { ADMIN, VIEWER, sessionEpoch } from "./dashboardRoles.js";
import { matchesDashboardPassword, usesDefaultPassword } from "./dashboardPassword.js";
import { shouldUseSecureCookie } from "./cookieTransport.js";
import startupConfig from "../../../startup-config.cjs";

export { shouldUseSecureCookie } from "./cookieTransport.js";

const SESSION_MAX_AGE_SEC = 24 * 60 * 60;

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

export async function createDashboardAuthToken(claims, settings = null) {
  if (![ADMIN, VIEWER].includes(claims?.role)) throw new Error("Invalid dashboard role");
  return new SignJWT({ ...claims, authenticated: true, sessionEpoch: sessionEpoch(settings ?? await getSettings()) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setJti(crypto.randomUUID())
    .setExpirationTime("24h")
    .sign(SECRET);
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
    const { payload } = await jwtVerify(token, SECRET, { algorithms: ["HS256"], requiredClaims: ["exp", "jti"] });
    if (payload.authenticated !== true || ![ADMIN, VIEWER].includes(payload.role)) return null;
    if (await isDashboardSessionRevoked(payload.jti)) return null;
    const settings = await getSettings();
    if (payload.sessionEpoch !== sessionEpoch(settings)) return null;
    if (payload.role === ADMIN && !payload.oidc && !payload.saml) {
      // Cookies issued by older versions using the default were unrestricted.
      // Require a fresh local login to obtain a password setup session.
      if ((payload.mustChangePassword === true) !== await usesDefaultPassword(settings)) return null;
      if (payload.mustChangePassword && payload.passwordSetup !== true) return null;
    }
    return payload;
  } catch {
    return null;
  }
}

export async function setDashboardAuthCookie(cookieStore, request, claims, settings) {
  const token = await createDashboardAuthToken(claims, settings);
  cookieStore.set("auth_token", token, {
    httpOnly: true,
    secure: shouldUseSecureCookie(request),
    sameSite: "lax",
    path: "/",
    maxAge: SESSION_MAX_AGE_SEC,
  });
}

export function clearDashboardAuthCookie(cookieStore) {
  cookieStore.delete("auth_token");
}

// Sign out this one session server-side, so a copied cookie stops working too.
export async function revokeDashboardAuthToken(token) {
  if (!token) return false;
  try {
    const { payload } = await jwtVerify(token, SECRET, { algorithms: ["HS256"], requiredClaims: ["exp", "jti"] });
    await revokeDashboardSessionId(payload.jti, payload.exp);
    return true;
  } catch {
    return false;
  }
}

// Verify the current dashboard password (re-auth for sensitive actions).
export async function verifyDashboardPassword(password) {
  return matchesDashboardPassword(password, await getSettings());
}
