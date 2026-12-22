import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { getModelDiscoveryState, runModelDiscovery } from "@/lib/modelDiscovery/sync.js";

export async function GET(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  return NextResponse.json(await getModelDiscoveryState(), {
    headers: { "Cache-Control": "no-store" },
  });
}

async function postHandler(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;

  const run = await runModelDiscovery();
  if (!run) return NextResponse.json({ error: "Model discovery is already running" }, { status: 409 });
  if (run.lastError) return NextResponse.json({ error: run.lastError }, { status: 503 });
  return NextResponse.json({ success: true, ...await getModelDiscoveryState() });
}

export const POST = withAudit("model.discovery", postHandler);
