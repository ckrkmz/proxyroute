import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import fs from "node:fs";
import { getSyncState, syncModelCatalog } from "@/lib/modelCatalog/sync.js";
import { CATALOG_FILE } from "open-sse/providers/catalogOverride.js";
import { requireDashboardAdmin } from "@/dashboardGuard";

// GET /api/models/catalog-sync - Sync status and what the catalog currently holds
export async function GET() {
  const state = getSyncState();
  let catalog = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(CATALOG_FILE, "utf8"));
    catalog = {
      syncedAt: parsed.syncedAt,
      models: Object.keys(parsed.models || {}).length,
      providers: Object.keys(parsed.providers || {}).length,
      bytes: fs.statSync(CATALOG_FILE).size,
    };
  } catch {
    catalog = null;
  }
  return NextResponse.json({ ...state, catalog });
}

// POST /api/models/catalog-sync - Run a sync now instead of waiting for the timer
async function postHandler(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  const result = await syncModelCatalog();
  if (!result) {
    return NextResponse.json({ error: getSyncState().lastError || "sync in progress" }, { status: 503 });
  }
  return NextResponse.json({ success: true, result });
}

export const POST = withAudit("model.catalog.sync", postHandler);
