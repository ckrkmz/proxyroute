import fs from "node:fs";
import { getSyncState, syncModelCatalog } from "@/lib/modelCatalog/sync.js";
import { CATALOG_FILE } from "open-sse/providers/catalogOverride.js";
import { isRecord } from "open-sse/providers/pricingRates.js";
import { adminOnly, json, timestamp, withAudit } from "@/app/api/pricing/management.js";
import { syncResult, syncState } from "@/app/api/pricing/catalogStatus.js";

export const dynamic = "force-dynamic";

function readCatalog() {
  try {
    const file = fs.readFileSync(CATALOG_FILE, "utf8");
    const parsed = JSON.parse(file);
    if (!isRecord(parsed?.models) || !isRecord(parsed?.providers)) return null;
    return {
      syncedAt: timestamp(parsed.syncedAt),
      models: Object.keys(parsed.models).length,
      providers: Object.keys(parsed.providers).length,
      bytes: Buffer.byteLength(file),
    };
  } catch {
    return null;
  }
}

export const GET = adminOnly(async () => json({
  ...syncState(getSyncState()),
  catalog: readCatalog(),
}), "Could not load catalog status");

async function postHandler() {
  const result = syncResult(await syncModelCatalog());
  if (result?.status === "updated" || result?.status === "unchanged") {
    return json({ success: true, result });
  }
  if (result?.status === "partial") {
    return json({ success: false, result, error: "Catalog sync completed for only some sources" }, 503);
  }
  return json({ success: false, result, error: "Catalog sync unavailable" }, 503);
}

export const POST = withAudit("model.catalog.sync", postHandler, "Catalog sync failed");
