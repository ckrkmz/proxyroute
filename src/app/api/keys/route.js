import { KeyConnectionError } from "@/lib/db/index.js";
import { hasValidCliToken } from "@/dashboardGuard";
import { requireSensitiveKeyAccess } from "@/lib/auth/sensitiveKeyAccess";
import { audit } from "@/lib/observability/audit";
import { validateKeyPolicy } from "@/shared/utils/keyPolicy.js";
import { validateKeyAccessInput } from "@/shared/utils/keyAccess.js";
import { NEW_KEY_LIMITS, requestLimits } from "@/shared/utils/requestWindows.js";
import { getAdapter } from "@/lib/db/driver.js";
import { NextResponse } from "next/server";
import { getApiKeys, getApiKeySummaries, createApiKey } from "@/lib/localDb";
import { getConsistentMachineId } from "@/shared/utils/machineId";

export const dynamic = "force-dynamic";

// SQL.js cannot enforce quotas and rejects limited keys, so it gets no default limits.
async function newKeyLimits() {
  return (await getAdapter()).driver === "sql.js" ? requestLimits({}) : NEW_KEY_LIMITS;
}

// GET /api/keys - List API keys
export async function GET(request) {
  try {
    const view = new URL(request.url).searchParams.get("view");
    if (view !== null && view !== "summary") {
      return NextResponse.json({ error: "Unknown key view" }, { status: 400 });
    }
    const cli = view === null && await hasValidCliToken(request);
    const keys = view === "summary" ? await getApiKeySummaries() : await getApiKeys();
    return NextResponse.json({ keys: cli ? keys : keys.map(({ key, ...meta }) => meta),
      ...(view === null && !cli && { newKeyLimits: await newKeyLimits() }) },
      { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "Failed to fetch keys" }, { status: 500 });
  }
}

// POST /api/keys - Create new API key
export async function POST(request) {
  try {
    const denied = await requireSensitiveKeyAccess(request);
    if (denied) return denied;
    const body = await request.json();
    const policy = validateKeyPolicy(body);
    if (policy.error) return NextResponse.json({ error: policy.error }, { status: 400 });
    const name = policy.value.name;
    if (body.access !== undefined) {
      const access = validateKeyAccessInput(body.access);
      if (!access.ok) return NextResponse.json({ error: access.error }, { status: 400 });
      policy.value.access = access.value;
    }

    if (!name) {
      return NextResponse.json({ error: "Name is required" }, { status: 400 });
    }

    // An omitted limit takes the default; an explicit null stays unlimited.
    policy.value = { ...await newKeyLimits(), ...policy.value };

    // Always get machineId from server
    const machineId = await getConsistentMachineId();
    const apiKey = await createApiKey(name, machineId, policy.value);

    await audit(request, "key.create", { target: apiKey.id });
    if (body.allowedConnections !== undefined || body.blockedProviders !== undefined) {
      await audit(request, "key.connections", {
        target: apiKey.id,
        fields: [
          ...(body.allowedConnections !== undefined ? ["allowedConnections"] : []),
          ...(body.blockedProviders !== undefined ? ["blockedProviders"] : []),
        ],
        count: apiKey.allowedConnections?.length ?? 0,
      });
    }
    return NextResponse.json({
      key: apiKey.key,
      name: apiKey.name,
      id: apiKey.id,
      keyVersion: apiKey.keyVersion,
      ...policy.value,
      allowedConnections: apiKey.allowedConnections,
      blockedProviders: apiKey.blockedProviders,
      access: apiKey.access,
      accessProgram: apiKey.accessProgram,
      machineId: apiKey.machineId,
    }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof KeyConnectionError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }
    return NextResponse.json({ error: "Failed to create key" }, { status: 500 });
  }
}
