import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import ingress from "../../../../../public-ingress.cjs";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { getDashboardAuthSession, clearDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { matchesDashboardPassword } from "@/lib/auth/dashboardPassword";
import { getClientIp, reserveLoginAttempt, recordFail, recordSuccess } from "@/lib/auth/loginLimiter";
import { setupFactor, consumeFactor } from "@/lib/auth/adminTotp";
import { getSettings, updateSettings } from "@/lib/db/repos/settingsRepo";
import { audit, sessionActor } from "@/lib/observability/audit";

const reply = (data, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const denied = () => reply({ error: "Sign in as an administrator to manage security." }, 403);

async function admin(request) {
  const session = await getDashboardAuthSession(request.cookies.get("auth_token")?.value);
  if (session?.role !== "admin" || session.mustChangePassword ||
      await requireDashboardAdmin(request, { requireCredential: true, verifiedSession: session })) return null;
  return session;
}

function summary(settings) {
  return {
    host: process.env.PROXYROUTE_PUBLIC_HOST || null,
    policy: settings.publicPolicy || ingress.defaults,
    bounds: ingress.bounds,
    timeoutOverride: process.env.PROXYROUTE_PUBLIC_TIMEOUT_SECONDS || null,
    enabled: !!settings.adminFactor,
    remaining: settings.adminFactor?.recovery.length ?? 0,
    login: settings.requireLogin === true,
  };
}

export async function GET(request) {
  if (!await admin(request)) return denied();
  return reply(summary(await getSettings()));
}

export async function POST(request) {
  const session = await admin(request);
  if (!session) return denied();
  const identity = sessionActor(session);
  const options = { expectedSessionEpoch: session.sessionEpoch };
  const body = await request.json().catch(() => null);
  const action = body?.action;
  if (action === "policy") {
    let publicPolicy;
    try { publicPolicy = ingress.validatePolicy(body.policy); }
    catch (error) { return reply({ error: error.message }, 400); }
    const saved = await updateSettings({ publicPolicy }, options);
    if (!saved) return denied();
    ingress.activate(publicPolicy);
    await audit(request, "security.policy", { identity });
    return reply(summary(saved));
  }
  if (!["setup", "enable", "disable"].includes(action)) return reply({ error: "Invalid action" }, 400);
  const ip = getClientIp(request);
  const attempt = reserveLoginAttempt(ip);
  if (attempt.locked) return reply({ error: "Try again in " + attempt.retryAfter + " seconds." }, 429);
  const fail = async () => {
    recordFail(ip);
    await audit(request, "security.reauth", { identity, result: "failure" });
    return reply({ error: "Invalid password, expired setup or invalid code." }, 401);
  };
  try {
    const settings = await getSettings();
    if (!settings.requireLogin) return denied();
    if (action !== "enable" && !await matchesDashboardPassword(body.password, settings)) return await fail();
    if (action === "setup") {
      const { secret, codes, pending } = setupFactor();
      const saved = await updateSettings(current => current.adminFactor || current.requireLogin === false
        ? null : { pendingFactor: { ...pending, session: session.jti } }, options);
      if (!saved) return denied();
      await audit(request, "security.2fa.setup", { identity });
      return reply({ secret, codes });
    }
    const saved = await updateSettings(current => {
      if (current.requireLogin === false) return null;
      if (action === "disable") {
        return consumeFactor(current.adminFactor, body.code) ? { pendingFactor: null, adminFactor: null } : null;
      }
      if (current.adminFactor || current.pendingFactor?.session !== session.jti) return null;
      const adminFactor = consumeFactor(current.pendingFactor, body.code);
      return adminFactor ? { pendingFactor: null, adminFactor } : null;
    }, { ...options, revokeSessions: true });
    if (!saved) return await fail();
    recordSuccess(ip);
    await audit(request, "security.2fa." + action, { identity });
    clearDashboardAuthCookie(await cookies());
    return reply({ signIn: true });
  } finally {
    attempt.release();
  }
}
