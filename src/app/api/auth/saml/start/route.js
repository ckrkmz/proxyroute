import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getSettings } from "@/lib/localDb";
import { buildSamlAuthorizeUrl, getSamlBaseUrl, isSamlConfigured, SAML_STATE_COOKIE, samlStateCookieOptions } from "@/lib/auth/saml.js";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";

export async function GET(request) {
  const settings = await getSettings();
  const origin = getSamlBaseUrl(request, settings);
  try {
    if (activeSsoType(settings) !== "saml" || !isSamlConfigured(settings)) {
      return NextResponse.redirect(new URL("/login?error=saml_not_configured", origin));
    }

    const cookieOptions = samlStateCookieOptions(request);
    const url = new URL(request.url);
    const host = request.headers.get("host") || url.host;
    const localDev = process.env.NODE_ENV === "development" && url.protocol === "http:" && /^localhost(?::\d+)?$/i.test(host);
    if (!cookieOptions.secure && !localDev) {
      return NextResponse.redirect(new URL("/login?error=saml_https_required", origin));
    }

    const { authorizeUrl, requestId } = await buildSamlAuthorizeUrl(request, settings);
    const cookieStore = await cookies();
    cookieStore.set(SAML_STATE_COOKIE, requestId, cookieOptions);

    return NextResponse.redirect(authorizeUrl);
  } catch (error) {
    return NextResponse.redirect(
      new URL(`/login?error=${encodeURIComponent(error.message || "saml_start_failed")}`, origin)
    );
  }
}
