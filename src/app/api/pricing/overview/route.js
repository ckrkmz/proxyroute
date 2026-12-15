import { NextResponse } from "next/server";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { getPricingOverview } from "@/lib/db/repos/pricingRepo.js";
import { getPricingCatalogInfo } from "open-sse/providers/catalogPricingFile.js";
import { getSyncState } from "@/lib/modelCatalog/sync.js";

export const dynamic = "force-dynamic";

// GET /api/pricing/overview — models in use, the rate each is billed at and its source.
export async function GET(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  try {
    const [{ days, models }, catalog] = await Promise.all([getPricingOverview(30), getPricingCatalogInfo()]);
    const { lastSync, lastError, running } = getSyncState();
    return NextResponse.json(
      { days, models, catalog: { ...catalog, lastSync, lastError, running } },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("[pricing] overview failed", error?.message);
    return NextResponse.json({ error: "Could not load pricing overview" }, { status: 500 });
  }
}
