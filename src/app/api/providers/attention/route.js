import { requireDashboardAdmin } from "@/dashboardGuard";
import { getProviderConnections } from "@/models";
import { summarizeProviderAttention } from "@/shared/utils/providerAttention";

export const dynamic = "force-dynamic";

// Counts only (provider id + problem kind): no names, emails or credentials leave here.
export async function GET(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  const summary = summarizeProviderAttention(await getProviderConnections());
  return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
}
