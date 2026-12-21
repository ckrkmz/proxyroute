import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import { buildSamlAuthorizeUrl, getSamlBaseUrl, isSamlConfigured, SAML_STATE_COOKIE, samlStateCookieOptions } from "@/lib/auth/saml.js";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";
import { createDashboardReauthFlow, DASHBOARD_REAUTH_FLOW_COOKIE, getDashboardAuthSession } from "@/lib/auth/dashboardSession";

export async function GET(request) {
  const settings = await getSettings();
  const origin = getSamlBaseUrl(request, settings);
  const reauth = new URL(request.url).searchParams.get("reauth") === "1";
  const failure = (code) => NextResponse.redirect(new URL(
    reauth ? "/api/auth/reauth/result?status=failed" : `/login?error=${encodeURIComponent(code)}`, origin));
  try {
    if (activeSsoType(settings) !== "saml" || !isSamlConfigured(settings)) {
      return failure("saml_not_configured");
    }

    const cookieOptions = samlStateCookieOptions(request);
    const url = new URL(request.url);
    const host = request.headers.get("host") || url.host;
    const localDev = process.env.NODE_ENV === "development" && url.protocol === "http:" && /^localhost(?::\d+)?$/i.test(host);
    if (!cookieOptions.secure && (reauth || !localDev)) return failure("saml_https_required");

    const cookieStore = await cookies();
    const session = reauth ? await getDashboardAuthSession(cookieStore.get("auth_token")?.value) : null;
    if (reauth && (session?.role !== "admin" || session.mustChangePassword || !session.saml)) return failure("saml_reauth_invalid");
    const { authorizeUrl, requestId } = await buildSamlAuthorizeUrl(request, settings, reauth);
    if (reauth) cookieStore.set(DASHBOARD_REAUTH_FLOW_COOKIE, await createDashboardReauthFlow(session, "saml", requestId), cookieOptions);
    cookieStore.set(SAML_STATE_COOKIE, reauth ? "reauth." + requestId : requestId, cookieOptions);

    return NextResponse.redirect(authorizeUrl);
  } catch (error) {
    return failure(error.message || "saml_start_failed");
  }
}
