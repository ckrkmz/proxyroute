import { audit } from "@/lib/observability/audit";
import { NextResponse } from "next/server";
import { dashboardCookieTransport } from "@/lib/auth/cookieTransport";
import { consumeFactor } from "@/lib/auth/adminTotp.js";
import { updateSettings } from "@/lib/db/repos/settingsRepo.js";
import { getSettings } from "@/lib/localDb";
import { cookies } from "next/headers";
import { setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { ensureInitialPassword, getInitialPassword, matchesDashboardPassword, usesDefaultPassword } from "@/lib/auth/dashboardPassword";
import { isOidcConfigured } from "@/lib/auth/oidc";
import { isSamlConfigured } from "@/lib/auth/saml.js";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";
import { checkLock, reserveLoginAttempt, recordFail, recordSuccess, getClientIp } from "@/lib/auth/loginLimiter";
import { isLocalPasswordSetup, proxyProblem, requireDashboardIngress } from "@/dashboardGuard";

const RESET_HINT = "Forgot password? Use ProxyRoute CLI → Settings → Reset Password, then read initial-password in the data directory.";
const NO_STORE_HEADERS = { "Cache-Control": "no-store" };

function lockedResponse({ retryAfter }) {
  return NextResponse.json(
    { error: `Too many failed attempts. Try again in ${retryAfter}s. ${RESET_HINT}`, retryAfter, resetHint: RESET_HINT },
    { status: 429, headers: { "Retry-After": String(retryAfter) } }
  );
}

async function postHandler(request) {
  let release;
  try {
    const ip = getClientIp(request);
    const lock = checkLock(ip);
    if (lock.locked) return lockedResponse(lock);

    const { password, code } = await request.json();
    let settings = await getSettings();

    // Block login via tunnel/tailscale if dashboard access is disabled
    const denied = await requireDashboardIngress(request, settings);
    if (denied) return denied;

    if (settings.authMode !== "both") {
      const ssoType = activeSsoType(settings);
      if (ssoType === "saml" && isSamlConfigured(settings)) {
        return NextResponse.json({ error: "Password login is disabled. Use SAML SSO sign in." }, { status: 403 });
      }
      if (ssoType === "oidc" && isOidcConfigured(settings)) {
        return NextResponse.json({ error: "Password login is disabled. Use OIDC sign in." }, { status: 403 });
      }
    }

    if (!dashboardCookieTransport(request)) {
      return NextResponse.json({ error: proxyProblem(request) ?? "Dashboard sign-in requires HTTPS or a direct localhost connection." },
        { status: 403, headers: NO_STORE_HEADERS });
    }

    const reservation = reserveLoginAttempt(ip);
    if (reservation.locked) return lockedResponse(reservation);
    release = reservation.release;

    if (!settings.password && !getInitialPassword()) settings = await ensureInitialPassword(settings);
    const mustChangePassword = await usesDefaultPassword(settings);
    if (mustChangePassword && !isLocalPasswordSetup(request, settings)) {
      return NextResponse.json(
        { success: false, error: "The initial password must be changed before remote access. Sign in on the ProxyRoute host to change it.", mustChangePassword },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (await matchesDashboardPassword(password, settings)) {
      if (settings.adminFactor) {
        if (!code) return NextResponse.json({ requiresFactor: true, error: "Enter an authenticator or recovery code." },
          { status: 401, headers: { ...NO_STORE_HEADERS, "X-Auth-Step": "factor" } });
        const verified = await updateSettings(current => {
          const adminFactor = consumeFactor(current.adminFactor, code);
          return adminFactor ? { adminFactor } : null;
        }, { expectedSessionEpoch: settings.sessionEpoch ?? 0 });
        if (!verified) {
          recordFail(ip);
          return NextResponse.json({ requiresFactor: true, error: "Invalid or already used code." },
            { status: 401, headers: NO_STORE_HEADERS });
        }
        if (code.trim().length === 24) await audit(request, "security.2fa.recovery", {
          identity: { actor: "password-admin", actorRole: "admin" },
        });
        settings = verified;
      }
      recordSuccess(ip);
      release();
      const cookieStore = await cookies();
      await setDashboardAuthCookie(cookieStore, request, {
        role: "admin", mustChangePassword, ...(mustChangePassword && { passwordSetup: true }),
      }, settings);

      return NextResponse.json({ success: true, mustChangePassword }, { headers: NO_STORE_HEADERS });
    }

    const { remainingBeforeLock } = recordFail(ip);
    const postLock = checkLock(ip);
    if (postLock.locked) return lockedResponse(postLock);
    return NextResponse.json(
      { error: `Invalid password. ${remainingBeforeLock} attempt(s) left before lockout.`, remainingBeforeLock },
      { status: 401 }
    );
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  } finally {
    release?.();
  }
}

export async function POST(request) {
  const response = await postHandler(request);
  if (response.headers.get("X-Auth-Step") === "factor") return response;
  await audit(request, "login", { identity: response.ok ? { actor: "password-admin", actorRole: "admin" } : { actor: "anonymous", actorRole: "anonymous" }, result: response.ok ? "success" : "failure" });
  return response;
}
