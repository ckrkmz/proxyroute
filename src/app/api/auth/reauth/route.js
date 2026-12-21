import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import { updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { audit } from "@/lib/observability/audit";
import { getDashboardAuthSession, setDashboardReauthCookie, touchDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { consumeFactor } from "@/lib/auth/adminTotp";
import { dashboardCookieTransport } from "@/lib/auth/cookieTransport";
import { matchesDashboardPassword } from "@/lib/auth/dashboardPassword";
import { getClientIp, recordFail, recordSuccess, reserveLoginAttempt } from "@/lib/auth/loginLimiter";
import { noStoreJson, requireSensitiveKeyAccess } from "@/lib/auth/sensitiveKeyAccess";
import { requireDashboardAdmin } from "@/dashboardGuard";

export async function GET(request) {
  const denied = await requireSensitiveKeyAccess(request);
  return denied ?? noStoreJson({ success: true });
}

export async function POST(request) {
  const cookieStore = await cookies();
  const session = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
  const denied = await requireDashboardAdmin(request, { requireCredential: true, verifiedSession: session });
  if (denied) return denied;
  if (session?.role !== "admin" || session.mustChangePassword || session.oidc || session.saml) {
    return noStoreJson({ error: "Use your existing sign-in method to verify your identity." }, 403);
  }
  if (!dashboardCookieTransport(request)) return noStoreJson({ error: "HTTPS or a direct localhost connection is required." }, 403);

  const body = await request.json().catch(() => null);
  if (typeof body?.password !== "string" || !body.password || body.password.length > 1024 ||
      (body.code !== undefined && (typeof body.code !== "string" || body.code.length > 64))) {
    return noStoreJson({ error: "Enter your password and, if configured, an authenticator or recovery code." }, 400);
  }

  const ip = getClientIp(request);
  const reservation = reserveLoginAttempt(ip);
  if (reservation.locked) return Response.json({ error: "Too many failed attempts. Try again later." }, {
    status: 429, headers: { "Retry-After": String(reservation.retryAfter), "Cache-Control": "no-store" },
  });
  const failed = async () => {
    recordFail(ip);
    await audit(request, "session.reauth", { result: "failure" });
    return noStoreJson({ error: "Incorrect password or verification code." }, 401);
  };

  try {
    const settings = await getSettings();
    if (!await matchesDashboardPassword(body.password, settings)) return await failed();
    if (settings.adminFactor) {
      if (!body.code) return noStoreJson({ requiresFactor: true, error: "Enter an authenticator or recovery code." }, 401);
      const updated = await updateSettings(current => {
        const adminFactor = consumeFactor(current.adminFactor, body.code);
        return adminFactor ? { adminFactor } : null;
      }, { expectedSessionEpoch: session.sessionEpoch });
      if (!updated) return await failed();
      if (body.code.trim().length === 24) await audit(request, "security.2fa.recovery");
    }
    const current = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
    if (!current || !await touchDashboardAuthSession(current)) return noStoreJson({ error: "Sign in again." }, 401);

    await setDashboardReauthCookie(cookieStore, request, session.jti);
    recordSuccess(ip);
    await audit(request, "session.reauth");
    return noStoreJson({ success: true });
  } finally {
    reservation.release();
  }
}
