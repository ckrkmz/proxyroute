import { audit, sessionActor } from "@/lib/observability/audit";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import {
  getSamlBaseUrl,
  isSamlConfigured,
  pickSamlDisplayName,
  pickSamlEmail,
  samlRoleAttributes,
  samlAuthentication,
  SAML_STATE_COOKIE,
  samlStateCookieOptions,
  validateSamlResponse,
} from "@/lib/auth/saml.js";
import { SSO_ACCESS_DENIED, ssoRole } from "@/lib/auth/dashboardRoles";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";
import { completeDashboardReauthFlow, DASHBOARD_REAUTH_FLOW_COOKIE, setDashboardAuthCookie, setDashboardReauthCookie } from "@/lib/auth/dashboardSession";
import { checkLock, recordFail, recordSuccess, getClientIp } from "@/lib/auth/loginLimiter";

async function callback(request, outcome) {
  const settings = await getSettings();
  const origin = getSamlBaseUrl(request, settings);
  const ip = getClientIp(request);
  const redirect = (path) => NextResponse.redirect(new URL(path, origin), 303);

  const cookieStore = await cookies();
  const state = cookieStore.get(SAML_STATE_COOKIE)?.value;
  const reauth = state?.startsWith("reauth.");
  outcome.reauth = reauth;
  const failure = (code) => redirect(reauth ? "/api/auth/reauth/result?status=failed" : `/login?error=${encodeURIComponent(code)}`);
  const storedRequestId = reauth ? state.slice("reauth.".length) : state;
  const flow = reauth ? cookieStore.get(DASHBOARD_REAUTH_FLOW_COOKIE)?.value : null;
  // Deleting by name alone would clear the default path instead of the ACS path.
  const clearOptions = { ...samlStateCookieOptions(request), maxAge: 0 };
  if (flow) cookieStore.set(DASHBOARD_REAUTH_FLOW_COOKIE, "", clearOptions);
  cookieStore.set(SAML_STATE_COOKIE, "", clearOptions);

  const lock = checkLock(ip);
  if (lock.locked) {
    return failure(`Too many failed attempts. Try again in ${lock.retryAfter}s.`);
  }

  try {
    if (activeSsoType(settings) !== "saml" || !isSamlConfigured(settings)) {
      recordFail(ip);
      return failure("saml_not_configured");
    }
    if (!storedRequestId || (reauth && !flow)) return failure("saml_missing_state");

    const formData = await request.formData();
    const SAMLResponse = formData.get("SAMLResponse");

    if (!SAMLResponse) {
      recordFail(ip);
      return failure("saml_missing_response");
    }

    const profile = await validateSamlResponse(request, { SAMLResponse }, storedRequestId, settings);

    const samlEmail = pickSamlEmail(profile, settings) || null;
    const samlName = pickSamlDisplayName(profile, settings) || "SAML user";

    const authentication = samlAuthentication(profile, settings);
    const { email, groups } = samlRoleAttributes(profile, settings);
    const role = ssoRole(settings, email, groups);
    // The assertion is valid, so this does not count towards the sign-in lockout.
    if (!role) return failure(SSO_ACCESS_DENIED);
    const claims = {
      role,
      saml: true,
      samlEmail,
      samlName,
      samlSubject: authentication.subject,
      authTime: authentication.authTime,
    };
    if (reauth) {
      const sid = await completeDashboardReauthFlow({
        token: flow, method: "saml", state: storedRequestId, subject: claims.samlSubject,
        role: claims.role, authTime: claims.authTime, settings,
      });
      if (!sid) return failure("saml_reauth_invalid");
      await setDashboardReauthCookie(cookieStore, request, sid, claims.authTime);
      recordSuccess(ip);
      outcome.identity = sessionActor(claims);
      return redirect("/api/auth/reauth/result?status=verified");
    }
    await setDashboardAuthCookie(cookieStore, request, claims, settings);
    recordSuccess(ip);
    outcome.identity = sessionActor(claims);

    return redirect("/dashboard");
  } catch {
    recordFail(ip);
    return failure("saml_acs_failed");
  }
}

export async function POST(request) {
  const outcome = {};
  try { return await callback(request, outcome); }
  finally {
    await audit(request, outcome.reauth ? "session.reauth" : "login", { identity: outcome.identity ?? { actor: "saml", actorRole: "anonymous" },
      result: outcome.identity ? "success" : "failure" });
  }
}
