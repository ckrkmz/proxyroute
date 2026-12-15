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
  SAML_STATE_COOKIE,
  samlStateCookieOptions,
  validateSamlResponse,
} from "@/lib/auth/saml.js";
import { ssoRole } from "@/lib/auth/dashboardRoles";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";
import { setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { checkLock, recordFail, recordSuccess, getClientIp } from "@/lib/auth/loginLimiter";

async function callback(request, outcome) {
  const settings = await getSettings();
  const origin = getSamlBaseUrl(request, settings);
  const ip = getClientIp(request);
  const redirect = (path) => NextResponse.redirect(new URL(path, origin), 303);

  const cookieStore = await cookies();
  const storedRequestId = cookieStore.get(SAML_STATE_COOKIE)?.value;
  // Deleting by name alone would clear the default path instead of the ACS path.
  cookieStore.set(SAML_STATE_COOKIE, "", { ...samlStateCookieOptions(request), maxAge: 0 });

  const lock = checkLock(ip);
  if (lock.locked) {
    return redirect(`/login?error=${encodeURIComponent(`Too many failed attempts. Try again in ${lock.retryAfter}s.`)}`);
  }

  try {
    if (activeSsoType(settings) !== "saml" || !isSamlConfigured(settings)) {
      recordFail(ip);
      return redirect("/login?error=saml_not_configured");
    }
    if (!storedRequestId) return redirect("/login?error=saml_missing_state");

    const formData = await request.formData();
    const SAMLResponse = formData.get("SAMLResponse");

    if (!SAMLResponse) {
      recordFail(ip);
      return redirect("/login?error=saml_missing_response");
    }

    const profile = await validateSamlResponse(request, { SAMLResponse }, storedRequestId, settings);

    const samlEmail = pickSamlEmail(profile, settings) || null;
    const samlName = pickSamlDisplayName(profile, settings) || "SAML user";

    recordSuccess(ip);

    const { email, groups } = samlRoleAttributes(profile, settings);
    const claims = {
      role: ssoRole(settings, email, groups),
      saml: true,
      samlEmail,
      samlName,
    };
    await setDashboardAuthCookie(cookieStore, request, claims, settings);
    outcome.identity = sessionActor(claims);

    return redirect("/dashboard");
  } catch {
    recordFail(ip);
    return redirect("/login?error=saml_acs_failed");
  }
}

export async function POST(request) {
  const outcome = {};
  try { return await callback(request, outcome); }
  finally {
    await audit(request, "login", { identity: outcome.identity ?? { actor: "saml", actorRole: "anonymous" },
      result: outcome.identity ? "success" : "failure" });
  }
}
