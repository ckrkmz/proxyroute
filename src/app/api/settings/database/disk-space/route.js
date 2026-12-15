import { requireDashboardAdmin } from "@/dashboardGuard";
import { getDiskSpace } from "@/lib/diskSpace";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

// /api/settings/database is an ALWAYS_PROTECTED prefix.
export async function GET(request) {
  const denied = await requireDashboardAdmin(request, { requireCredential: true });
  if (denied) return denied;

  try {
    return Response.json(await getDiskSpace(), { headers });
  } catch {
    return Response.json({ error: "Disk space information unavailable" }, { status: 503, headers });
  }
}
