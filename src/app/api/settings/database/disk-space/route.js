import { requireDashboardAdmin } from "@/dashboardGuard";
import { getDiskSpace } from "@/lib/diskSpace";
import { managementError, managementJson, withManagementRoute } from "@/lib/http/managementRoute.js";

export const dynamic = "force-dynamic";

// /api/settings/database is an ALWAYS_PROTECTED prefix.
export const GET = withManagementRoute("database.disk-space", async request => {
  const denied = await requireDashboardAdmin(request, { requireCredential: true });
  if (denied) return denied;

  try {
    return managementJson(await getDiskSpace());
  } catch {
    return managementError("Disk space information unavailable", 503);
  }
});
