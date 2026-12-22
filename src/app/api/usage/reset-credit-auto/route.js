import { withAudit } from "@/lib/observability/auditRoute.js";
import { getAdapter } from "@/lib/db/driver.js";
import { pendingReset } from "@/lib/db/repos/resetClaims.js";
import { getProviderConnections, getSettings, updateSettings } from "@/lib/db/index.js";
import { audit, auditActor } from "@/lib/observability/audit";
import { configureResetCreditAutoUse, getAutoUseNextExpiry } from "@/shared/services/resetCreditAutoUse";
import {
  MAX_LEAD_MINUTES,
  MIN_LEAD_MINUTES,
  RESET_CREDIT_AUTO_USE_KEY as KEY,
  isValidLeadMinutes,
  normalizeAutoUseConfig,
  supportsResetCredits,
} from "@/shared/services/resetCreditAutoUseConfig";

export const dynamic = "force-dynamic";

async function listAccounts() {
  return (await getProviderConnections()).filter(supportsResetCredits);
}

async function respond(settings) {
  const db = await getAdapter();
  const accounts = (await listAccounts()).map((conn) => ({
    id: conn.id,
    provider: conn.provider,
    name: conn.name || conn.displayName || conn.email || conn.id,
    isActive: conn.isActive !== false,
    nextExpiresAt: getAutoUseNextExpiry(conn.id),
    reviewAt: pendingReset(db, conn),
    last: conn.autoResetCredit?.at // absent while only an unfinished attempt is saved
      ? { at: conn.autoResetCredit.at, ok: conn.autoResetCredit.ok, message: conn.autoResetCredit.message }
      : null,
  }));
  return Response.json({ config: normalizeAutoUseConfig(settings[KEY]), accounts }, { headers: { "Cache-Control": "no-store" } });
}

export async function GET() {
  try {
    return await respond(await getSettings());
  } catch (error) {
    console.warn(`[AutoReset] ${error.message}`);
    return Response.json({ error: "Failed to load auto-reset settings" }, { status: 500 });
  }
}

// Accepts any subset of { enabled, leadMinutes, connections: { [id]: boolean } }.
async function patchHandler(request) {
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return Response.json({ error: "Invalid request body" }, { status: 400 });
  }
  const { enabled, leadMinutes, connections } = body;
  if (enabled !== undefined && typeof enabled !== "boolean") {
    return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
  }
  if (leadMinutes !== undefined && !isValidLeadMinutes(leadMinutes)) {
    return Response.json({ error: `leadMinutes must be an integer from ${MIN_LEAD_MINUTES} to ${MAX_LEAD_MINUTES}` }, { status: 400 });
  }
  if (connections !== undefined && (!connections || typeof connections !== "object" || Array.isArray(connections)
      || Object.values(connections).some((value) => typeof value !== "boolean"))) {
    return Response.json({ error: "connections must map account ids to booleans" }, { status: 400 });
  }

  try {
    const known = new Set((await listAccounts()).map((conn) => conn.id));
    if (Object.keys(connections || {}).some((id) => !known.has(id))) {
      return Response.json({ error: "Unknown or unsupported account" }, { status: 400 });
    }
    const identity = await auditActor(request);
    // Derived inside the transaction so concurrent edits do not overwrite each other.
    const settings = await updateSettings((current) => {
      const config = normalizeAutoUseConfig(current[KEY]);
      const merged = { ...config.connections, ...connections };
      return {
        [KEY]: {
          enabled: enabled ?? config.enabled,
          leadMinutes: leadMinutes ?? config.leadMinutes,
          connections: Object.fromEntries(Object.entries(merged).filter(([id]) => known.has(id))),
        },
      };
    });
    await audit(request, "settings.update", { identity, fields: [KEY] });
    configureResetCreditAutoUse(settings);
    return await respond(settings);
  } catch (error) {
    console.warn(`[AutoReset] ${error.message}`);
    return Response.json({ error: "Failed to save auto-reset settings" }, { status: 500 });
  }
}

export const PATCH = withAudit("settings.update", patchHandler);
