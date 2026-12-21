import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  buildOidcAuthorizationUrl,
  createOidcNonce,
  createOidcState,
  createPkcePair,
  fetchOidcDiscovery,
  getOidcRuntimeConfig,
  getPublicOrigin,
} from "@/lib/auth/oidc";
import {
  createDashboardReauthFlow, dashboardCookieOptions, getDashboardAuthSession,
  DASHBOARD_REAUTH_FLOW_COOKIE, DASHBOARD_REAUTH_FLOW_SECONDS,
} from "@/lib/auth/dashboardSession";

export async function GET(request) {
  const reauth = new URL(request.url).searchParams.get("reauth") === "1";
  const failure = (code) => NextResponse.redirect(new URL(
    reauth ? "/api/auth/reauth/result?status=failed" : `/login?error=${encodeURIComponent(code)}`, getPublicOrigin(request)));
  try {
    const config = await getOidcRuntimeConfig();
    if (!config) return failure("oidc_not_configured");
    // Don't send a browser to the IdP if it cannot accept the state cookie.
    const baseOptions = dashboardCookieOptions(request, DASHBOARD_REAUTH_FLOW_SECONDS);
    const cookieStore = await cookies();
    const session = reauth ? await getDashboardAuthSession(cookieStore.get("auth_token")?.value) : null;
    if (reauth && (session?.role !== "admin" || session.mustChangePassword || !session.oidc)) return failure("oidc_reauth_invalid");

    const discovery = await fetchOidcDiscovery(config.issuerUrl);
    const state = (reauth ? "reauth." : "") + createOidcState();
    const nonce = createOidcNonce();
    const { verifier, challenge } = createPkcePair();
    const redirectUri = `${getPublicOrigin(request)}/api/auth/oidc/callback`;
    const authUrl = buildOidcAuthorizationUrl({
      authorizationEndpoint: discovery.authorization_endpoint,
      clientId: config.clientId,
      redirectUri,
      scopes: config.scopes,
      state,
      nonce,
      codeChallenge: challenge,
      forceReauth: reauth,
    });

    if (reauth) cookieStore.set(DASHBOARD_REAUTH_FLOW_COOKIE, await createDashboardReauthFlow(session, "oidc", state),
      { ...baseOptions, path: "/api/auth/oidc/callback" });
    cookieStore.set("oidc_state", state, baseOptions);
    cookieStore.set("oidc_nonce", nonce, baseOptions);
    cookieStore.set("oidc_code_verifier", verifier, baseOptions);

    return NextResponse.redirect(authUrl);
  } catch (error) {
    return failure(error.message || "oidc_start_failed");
  }
}
