import { audit, sessionActor } from "@/lib/observability/audit";
import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  exchangeOidcCode,
  fetchOidcDiscovery,
  getOidcRuntimeConfig,
  getPublicOrigin,
  pickOidcDisplayName,
  pickOidcEmail,
  verifyOidcIdToken,
} from "@/lib/auth/oidc";
import { SSO_ACCESS_DENIED, ssoRole } from "@/lib/auth/dashboardRoles";
import {
  completeDashboardReauthFlow, DASHBOARD_REAUTH_FLOW_COOKIE, setDashboardAuthCookie, setDashboardReauthCookie,
  getDashboardAuthSession,
} from "@/lib/auth/dashboardSession";

function clearOidcCookies(cookieStore) {
  cookieStore.delete("oidc_state");
  cookieStore.delete("oidc_nonce");
  cookieStore.delete("oidc_code_verifier");
}

async function callback(request, outcome) {
  const url = new URL(request.url);
  const state = url.searchParams.get("state");
  const reauth = state?.startsWith("reauth.");
  outcome.reauth = reauth;
  const redirect = (path) => NextResponse.redirect(new URL(path, getPublicOrigin(request)));
  const failure = (code) => redirect(reauth ? "/api/auth/reauth/result?status=failed" : `/login?error=${encodeURIComponent(code)}`);
  const error = url.searchParams.get("error");
  if (error) return failure(error);

  const code = url.searchParams.get("code");
  if (!code || !state) return failure("oidc_missing_code");

  const cookieStore = await cookies();
  const storedState = cookieStore.get("oidc_state")?.value;
  const storedNonce = cookieStore.get("oidc_nonce")?.value;
  const codeVerifier = cookieStore.get("oidc_code_verifier")?.value;
  const flow = reauth ? cookieStore.get(DASHBOARD_REAUTH_FLOW_COOKIE)?.value : null;
  if (flow) cookieStore.set(DASHBOARD_REAUTH_FLOW_COOKIE, "", { path: "/api/auth/oidc/callback", maxAge: 0 });

  if (!storedState || !storedNonce || !codeVerifier || storedState !== state || (reauth && !flow)) {
    clearOidcCookies(cookieStore);
    return failure("oidc_invalid_state");
  }

  try {
    const config = await getOidcRuntimeConfig();
    if (!config) {
      clearOidcCookies(cookieStore);
      return failure("oidc_not_configured");
    }

    const discovery = await fetchOidcDiscovery(config.issuerUrl);
    const discoveredIssuer = discovery.issuer || config.issuerUrl;
    const redirectUri = `${getPublicOrigin(request)}/api/auth/oidc/callback`;
    const tokenData = await exchangeOidcCode({
      tokenEndpoint: discovery.token_endpoint,
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      redirectUri,
      codeVerifier,
    });

    if (!tokenData.id_token) {
      throw new Error("OIDC provider did not return an id_token");
    }

    const payload = await verifyOidcIdToken({
      idToken: tokenData.id_token,
      issuer: discoveredIssuer,
      audience: config.clientId,
      jwksUri: discovery.jwks_uri,
      nonce: storedNonce,
    });

    clearOidcCookies(cookieStore);
    const role = ssoRole(config, payload.email_verified === true ? payload.email : null, payload.groups);
    if (!role) return failure(SSO_ACCESS_DENIED);
    const claims = {
      role,
      oidc: true,
      oidcSub: payload.sub || null,
      oidcEmail: pickOidcEmail(payload) || null,
      oidcEmailVerified: payload.email_verified === true,
      oidcName: pickOidcDisplayName(payload),
      authTime: Number.isSafeInteger(payload.auth_time) ? payload.auth_time : null,
    };
    if (reauth) {
      const current = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
      if (!current) return failure("oidc_reauth_invalid");
      const sid = await completeDashboardReauthFlow({
        token: flow, method: "oidc", state, subject: claims.oidcSub, role: claims.role, authTime: claims.authTime, settings: config,
      });
      if (sid !== current.jti) return failure("oidc_reauth_invalid");
      await setDashboardReauthCookie(cookieStore, request, sid, claims.authTime);
      outcome.identity = sessionActor(claims);
      return redirect("/api/auth/reauth/result?status=verified");
    }
    await setDashboardAuthCookie(cookieStore, request, claims, config);
    outcome.identity = sessionActor(claims);

    return redirect("/dashboard");
  } catch (error) {
    clearOidcCookies(cookieStore);
    return failure(error.message || "oidc_callback_failed");
  }
}

export async function GET(request) {
  const outcome = {};
  try { return await callback(request, outcome); }
  finally {
    await audit(request, outcome.reauth ? "session.reauth" : "login", { identity: outcome.identity ?? { actor: "oidc", actorRole: "anonymous" },
      result: outcome.identity ? "success" : "failure" });
  }
}
