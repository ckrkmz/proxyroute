import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import ingress from "../../../../../public-ingress.cjs";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { getDashboardAuthSession, clearDashboardAuthCookie, hasFreshDashboardAuth } from "@/lib/auth/dashboardSession";
import { withManagementRoute } from "@/lib/http/managementRoute";
import { readJsonObject, isJsonObject, string, validateObject } from "@/lib/http/requestValidation";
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

export const GET = withManagementRoute("security.read", async request => {
  if (!await admin(request)) return denied();
  return reply(summary(await getSettings()));
});

const inputs = {
  policy: { policy: isJsonObject },
  setup: { password: string(4096, 1) },
  enable: { code: string(64, 1) },
  disable: { password: string(4096, 1), code: string(64, 1) },
};

const postHandler = withManagementRoute("security.change", async request => {
  const session = await admin(request);
  if (!session) return denied();
  const identity = sessionActor(session);
  const options = { expectedSessionEpoch: session.sessionEpoch };
  const input = await readJsonObject(request, { maxBytes: 16384 });
  const { action } = input;
  if (typeof action !== "string" || !Object.hasOwn(inputs, action)) return reply({ error: "Invalid action" }, 400);
  const body = validateObject(input, inputs[action], "Invalid security settings");
  if (action === "policy") {
    let publicPolicy;
    try { publicPolicy = ingress.validatePolicy(body.policy); }
    catch (error) { return reply({ error: error.message }, 400); }
    if (!await hasFreshDashboardAuth(request, session)) {
      const method = session.oidc ? "oidc" : session.saml ? "saml" : "password";
      return reply({ code: "reauth_required", error: "Verify your identity to change public API settings.", method,
        requiresFactor: method === "password" && Boolean((await getSettings()).adminFactor) }, 403);
    }
    const saved = await updateSettings({ publicPolicy }, options);
    if (!saved) return denied();
    ingress.activate(publicPolicy);
    await audit(request, "security.policy", { identity });
    return reply(summary(saved));
  }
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
});

export const POST = withAudit("security.change", postHandler);
