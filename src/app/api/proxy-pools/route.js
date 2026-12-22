import { describeAudit } from "@/lib/observability/audit.js";
import { withAudit } from "@/lib/observability/auditRoute.js";
import { MaskedSecretError, restoreUrlUserinfo } from "@/lib/secretMasking.js";
import { NextResponse } from "next/server";
import { createProxyPool, getProviderConnections, getProxyPools } from "@/models";
import { RELAY_POOL_TYPES, toProxyPoolResponse } from "@/lib/network/relayAuth.js";
import { providerUrlPolicyError, resolveProxyTarget } from "@/lib/network/providerUrlPolicy.js";

function toBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

const VALID_PROXY_TYPES = ["http", "vercel", "cloudflare", "deno", "netlify"];

function normalizeProxyPoolInput(body = {}) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const proxyUrl = typeof body?.proxyUrl === "string" ? body.proxyUrl.trim() : "";
  const noProxy = typeof body?.noProxy === "string" ? body.noProxy.trim() : "";
  const isActive = body?.isActive === undefined ? true : body.isActive === true;
  const strictProxy = body?.strictProxy === true;
  const type = VALID_PROXY_TYPES.includes(body?.type) ? body.type : "http";

  if (!name) {
    return { error: "Name is required" };
  }

  if (!proxyUrl) {
    return { error: "Proxy URL is required" };
  }

  return { name, proxyUrl, noProxy, isActive, strictProxy, type };
}

function buildUsageMap(connections = []) {
  const usageMap = new Map();

  for (const connection of connections) {
    const proxyPoolId = connection?.providerSpecificData?.proxyPoolId;
    if (!proxyPoolId) continue;

    usageMap.set(proxyPoolId, (usageMap.get(proxyPoolId) || 0) + 1);
  }

  return usageMap;
}

// GET /api/proxy-pools - List proxy pools
export async function GET(request) {
  try {
    const { searchParams } = new URL(request.url);
    const isActive = toBoolean(searchParams.get("isActive"));
    const includeUsage = searchParams.get("includeUsage") === "true";

    const filter = {};
    if (isActive !== undefined) {
      filter.isActive = isActive;
    }

    const proxyPools = (await getProxyPools(filter)).map(toProxyPoolResponse);

    if (!includeUsage) {
      return NextResponse.json({ proxyPools });
    }

    const connections = await getProviderConnections();
    const usageMap = buildUsageMap(connections);

    const enrichedProxyPools = proxyPools.map((pool) => ({
      ...pool,
      boundConnectionCount: usageMap.get(pool.id) || 0,
    }));

    return NextResponse.json({ proxyPools: enrichedProxyPools });
  } catch (error) {
    console.log("Error fetching proxy pools:", error);
    return NextResponse.json({ error: "Failed to fetch proxy pools" }, { status: 500 });
  }
}

// POST /api/proxy-pools - Create proxy pool
async function postHandler(request) {
  try {
    const body = await request.json();
    const normalized = normalizeProxyPoolInput(body);

    if (normalized.error) {
      return NextResponse.json({ error: normalized.error }, { status: 400 });
    }

    restoreUrlUserinfo(normalized.proxyUrl);
    await resolveProxyTarget(normalized.proxyUrl, { relay: RELAY_POOL_TYPES.has(normalized.type), requireResolution: false });
    // The browser cannot compare authenticated URLs after masking. For batch
    // imports, compare the full URL locally without returning its credentials.
    if (body.skipDuplicate === true) {
      const duplicate = (await getProxyPools()).some((pool) =>
        pool.proxyUrl?.trim() === normalized.proxyUrl && (pool.noProxy || "").trim() === normalized.noProxy);
      if (duplicate) return NextResponse.json({ skipped: true });
    }
    const proxyPool = await createProxyPool(normalized);
    describeAudit(request, { target: proxyPool.id, fields: Object.keys(normalized) });
    return NextResponse.json({ proxyPool: toProxyPoolResponse(proxyPool) }, { status: 201 });
  } catch (error) {
    if (error instanceof MaskedSecretError) return NextResponse.json({ error: error.message }, { status: 400 });
    const blocked = providerUrlPolicyError(error);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });
    console.log("Error creating proxy pool:", error);
    return NextResponse.json({ error: "Failed to create proxy pool" }, { status: 500 });
  }
}

export const POST = withAudit("proxy-pool.create", postHandler);
