import { requireDashboardAdmin } from "@/dashboardGuard";
import { getNotificationsRepo } from "@/lib/db/index.js";
import { withManagementRoute } from "@/lib/http/managementRoute.js";
import { readJsonObject } from "@/lib/http/requestValidation.js";
import { audit } from "@/lib/observability/audit.js";
import { invalidNotification } from "./requestSchema.js";

export function notificationAdminRoute(name, handler, { validate, action } = {}) {
  return withManagementRoute(name, async (request, { run }) => {
    const denied = await requireDashboardAdmin(request);
    if (denied) return denied;
    const response = await run(async () => {
      const body = validate ? validate(await readJsonObject(request, { invalidMessage: invalidNotification })) : undefined;
      return handler(await getNotificationsRepo(), body, Date.now());
    });
    // The old media type gate rejected the request before recording an action.
    if (action && response.status !== 415) await audit(request, action, { result: response.ok ? "success" : "failure" });
    return response;
  });
}
