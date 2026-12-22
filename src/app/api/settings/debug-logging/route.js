import { withAudit } from "@/lib/observability/auditRoute.js";
import { requireDashboardAdmin } from "@/dashboardGuard";
import { audit } from "@/lib/observability/audit";
import { updateDebugCaptureWindow } from "@/lib/db/index.js";
import { managementJson, withManagementRoute } from "@/lib/http/managementRoute.js";
import { integer, readJsonObject, validateObject } from "@/lib/http/requestValidation.js";

const invalidMinutes = "minutes must be an integer from 1 to 1440";
const captureWindow = { minutes: integer(1, 1440) };

function change(enable) {
  const action = enable ? "debug.enable" : "debug.disable";
  return withManagementRoute(action, async request => {
    const denied = await requireDashboardAdmin(request, { requireCredential: true });
    if (denied) return denied;
    let until = null;
    if (enable) {
      const body = await readJsonObject(request, { requireJson: false, invalidMessage: invalidMinutes });
      const { minutes } = validateObject(body, captureWindow, invalidMinutes);
      until = new Date(Date.now() + minutes * 60_000).toISOString();
    }
    await updateDebugCaptureWindow(until);
    await audit(request, action);
    return managementJson({ debugBodyLoggingUntil: until });
  });
}

export const POST = withAudit("debug.enable", change(true));
export const DELETE = withAudit("debug.disable", change(false), { required: false });
