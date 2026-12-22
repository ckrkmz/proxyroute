import { withAudit } from "@/lib/observability/auditRoute.js";
import { dashboardSettings } from "@/lib/dashboardSettings.js";
import { hasMaskedSettingsMetadata, MaskedSecretError, restoreSettingsMetadata } from "@/lib/secretMasking.js";
import { isCompressionProfile } from "open-sse/config/compressionProfiles.js";
import { validateHeadroomUrl } from "@/lib/headroom/transport.js";
import { audit, auditActor } from "@/lib/observability/audit";
import { ACCOUNT_STRATEGIES } from "@/shared/constants/accountRouting";
import { normalizeDomainList, normalizeEmailList, normalizeRoleList, SSO_ANYONE, SSO_RESTRICTED } from "@/lib/auth/dashboardRoles";
import { getInitialPassword, matchesDashboardPassword, removeInitialPasswordFile, validateNewPassword } from "@/lib/auth/dashboardPassword";
import { NextResponse } from "next/server";
import { getSettings, updateSettings } from "@/lib/localDb";
import { getAuditRetention, setAuditRetention } from "@/lib/db/index.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { resetComboRotation } from "open-sse/services/combo.js";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { maxLogRetentionDays, validRetention } from "@/lib/db/logRetention";
import { MIN_LOG_RETENTION_DAYS } from "@/shared/constants/logStorage";
import bcrypt from "bcryptjs";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const SETTINGS_RESPONSE_HEADERS = {
  "Cache-Control": "no-store"
};

// Secrets must never be mass-assigned from request body (CWE-915)
const PROTECTED_SETTING_KEYS = ["adminFactor", "pendingFactor", "publicPolicy", "password", "generatedPasswordPending", "mitmSudoEncrypted", "sessionEpoch", "debugBodyLoggingUntil", "canManageLogs", "logRetentionMaxDays"];

export async function GET(request) {
  try {
    const settings = await getSettings();
    
    const enableRequestLogs = process.env.ENABLE_REQUEST_LOGS === "true";
    const enableTranslator = process.env.ENABLE_TRANSLATOR === "true";
    
    return NextResponse.json({ 
      ...dashboardSettings(settings),
      enableRequestLogs,
      canManageLogs: !!request?.cookies && !(await requireDashboardAdmin(request, { requireCredential: true })),
      enableTranslator,
      logRetentionMaxDays: maxLogRetentionDays(),
      hasPassword: !!settings.password
    }, { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    return NextResponse.json({ error: "Cannot read settings" }, { status: 500 });
  }
}

async function patchHandler(request) {
  try {
    let body = await request.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return NextResponse.json({ error: "Expected a settings object" }, { status: 400 });
    }
    // Only the dedicated endpoints may replace headers or arm automatic resets.
    delete body.providerOverrides;
    delete body.resetCreditAutoUse;
    if (hasMaskedSettingsMetadata(body)) body = restoreSettingsMetadata(body, await getSettings());

    if (Object.hasOwn(body, "compressionProfile") && !isCompressionProfile(body.compressionProfile))
      return NextResponse.json({ error: "Invalid compression profile" }, { status: 400 });
    if (Object.hasOwn(body, "headroomUrl")) {
      try { validateHeadroomUrl(body.headroomUrl); }
      catch { return NextResponse.json({ error: "Expected a loopback or public HTTP(S) Headroom URL" }, { status: 400 }); }
    }

    // Strip protected secrets before any internal handling sets them
    for (const key of PROTECTED_SETTING_KEYS) delete body[key];

    for (const key of ["ssoAdminEmails", "ssoAdminGroups"]) {
      if (!Object.hasOwn(body, key)) continue;
      const list = normalizeRoleList(body[key], key === "ssoAdminEmails");
      if (!list) return NextResponse.json({ error: key + " must be a list of strings" }, { status: 400 });
      body[key] = list;
    }

    if (Object.hasOwn(body, "ssoAccess") && ![SSO_RESTRICTED, SSO_ANYONE].includes(body.ssoAccess))
      return NextResponse.json({ error: "Invalid SSO access setting" }, { status: 400 });
    for (const [key, normalize, problem] of [
      ["ssoAllowedEmails", normalizeEmailList, "Enter full email addresses for allowed SSO users"],
      ["ssoAllowedDomains", normalizeDomainList, "Enter allowed SSO domains such as example.com"],
      ["ssoAllowedGroups", normalizeRoleList, "ssoAllowedGroups must be a list of strings"],
    ]) {
      if (!Object.hasOwn(body, key)) continue;
      const list = normalize(body[key]);
      if (!list) return NextResponse.json({ error: problem }, { status: 400 });
      body[key] = list;
    }

    // If updating password, hash it
    if (body.newPassword) {
      const problem = validateNewPassword(body.newPassword);
      if (problem) return NextResponse.json({ error: problem }, { status: 400 });
      const settings = await getSettings();
      const currentHash = settings.password;

      // Verify current password if it exists
      if (currentHash) {
        if (!body.currentPassword) {
          return NextResponse.json({ error: "Current password required" }, { status: 400 });
        }
        const isValid = await matchesDashboardPassword(body.currentPassword, settings);
        if (!isValid) {
          return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      } else {
        // First time setting password, no current password needed
        if (body.currentPassword && body.currentPassword !== getInitialPassword()) {
           return NextResponse.json({ error: "Invalid current password" }, { status: 401 });
        }
      }

      const salt = await bcrypt.genSalt(10);
      body.password = await bcrypt.hash(body.newPassword, salt);
    }
    delete body.newPassword;
    delete body.currentPassword;

    if (Object.prototype.hasOwnProperty.call(body, "oidcClientSecret")) {
      if (typeof body.oidcClientSecret !== "string" || body.oidcClientSecret.trim() === "***") {
        return NextResponse.json({ error: "Enter a valid OIDC client secret" }, { status: 400 });
      }
      if (!body.oidcClientSecret.trim()) {
        delete body.oidcClientSecret;
      }
    }

    const { providerRouting, ...updates } = body;
    if (providerRouting !== undefined && (!providerRouting || typeof providerRouting.provider !== "string" ||
        !/^[a-z0-9][a-z0-9._-]*$/i.test(providerRouting.provider) ||
        Object.hasOwn(Object.prototype, providerRouting.provider) ||
        !(providerRouting.strategy === "" || Object.hasOwn(ACCOUNT_STRATEGIES, providerRouting.strategy)) ||
        (providerRouting.strategy === "round-robin" && !(Number.isSafeInteger(providerRouting.stickyLimit) && providerRouting.stickyLimit > 0)))) {
      return NextResponse.json({ error: "Invalid provider routing settings" }, { status: 400 });
    }
    if ("auditRetentionDays" in updates && !validRetention(updates.auditRetentionDays))
      return NextResponse.json({ error: `auditRetentionDays must be an integer from ${MIN_LOG_RETENTION_DAYS} to ${maxLogRetentionDays()}` }, { status: 400 });
    // Until it is set separately, audit retention follows an old short shared period. Keep what
    // applies now, so changing usage retention does not also shorten the audit log.
    if ("auditRetentionDays" in updates) await setAuditRetention((await getAuditRetention()).days);
    const identity = await auditActor(request);
    const settings = await updateSettings(updates, { providerRouting });

    if (Object.hasOwn(updates, "password")) {
      removeInitialPasswordFile();
      await audit(request, "password.change", { identity });
    }
    if (Object.keys(body).length) await audit(request, "settings.update", { identity, fields: Object.keys(body) });

    // Apply outbound proxy settings immediately (no restart required)
    if (
      Object.prototype.hasOwnProperty.call(body, "outboundProxyEnabled") ||
      Object.prototype.hasOwnProperty.call(body, "outboundProxyUrl") ||
      Object.prototype.hasOwnProperty.call(body, "outboundNoProxy")
    ) {
      applyOutboundProxyEnv(settings);
    }

    // Invalidate combo rotation state when strategy settings change
    if (
      Object.prototype.hasOwnProperty.call(body, "comboStrategy") ||
      Object.prototype.hasOwnProperty.call(body, "comboStickyRoundRobinLimit") ||
      Object.prototype.hasOwnProperty.call(body, "comboStrategies")
    ) {
      resetComboRotation();
    }

    if (
      Object.prototype.hasOwnProperty.call(body, "claudeAutoPing") ||
      Object.prototype.hasOwnProperty.call(body, "codexAutoPing")
    ) {
      // Keep the scheduler absent when no account opted in; load its provider graph only on demand.
      import("@/shared/services/quotaAutoPing")
        .then(({ configureQuotaAutoPing }) => {
          configureQuotaAutoPing(settings);
        })
        .catch((error) => console.warn("[AutoPing] settings update failed:", error.message));
    }

    return NextResponse.json(dashboardSettings(settings), { headers: SETTINGS_RESPONSE_HEADERS });
  } catch (error) {
    if (error.code === "SSO_POLICY") return NextResponse.json({ error: error.message }, { status: 400 });
    if (error.code === "PUBLIC_API_POLICY") return NextResponse.json({ error: error.message }, { status: 409 });
    if (error instanceof MaskedSecretError) return NextResponse.json({ error: error.message }, { status: 400 });
    return NextResponse.json({ error: "Cannot update settings" }, { status: 500 });
  }
}

export const PATCH = withAudit("settings.update", patchHandler);
