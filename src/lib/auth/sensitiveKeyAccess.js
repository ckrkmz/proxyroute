import { hasValidCliToken, requireDashboardAdmin, requireDashboardIngress } from "@/dashboardGuard";
import { getSettings } from "@/lib/localDb";
import { getDashboardAuthSession, hasFreshDashboardAuth } from "./dashboardSession.js";

export function noStoreJson(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

// The host CLI authenticates with the existing machine credential. Browser callers
// must have a real administrator session, even when dashboard login is optional.
export async function requireSensitiveKeyAccess(request) {
  const denied = await requireDashboardIngress(request);
  if (denied) return denied;
  const cli = await hasValidCliToken(request);
  const session = cli ? null : await getDashboardAuthSession(request.cookies?.get("auth_token")?.value);
  const forbidden = await requireDashboardAdmin(request, { requireCredential: true, verifiedSession: session });
  if (forbidden) {
    if (forbidden.status === 401) return noStoreJson({ error: "Sign in to manage API keys.", code: "sign_in_required" }, 401);
    return forbidden;
  }
  if (cli || await hasFreshDashboardAuth(request, session)) return null;

  const settings = await getSettings();
  return noStoreJson({
    error: "Verify your identity to manage API keys.",
    code: "reauth_required",
    method: session.oidc ? "oidc" : session.saml ? "saml" : "password",
    requiresFactor: !session.oidc && !session.saml && Boolean(settings.adminFactor),
  }, 403);
}
