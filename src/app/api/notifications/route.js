import { dashboardRole } from "@/dashboardGuard";
import { getNotificationsRepo } from "@/lib/db/index.js";
import { managementError, managementJson, withManagementRoute } from "@/lib/http/managementRoute.js";
import { optionalIntegerQuery } from "@/lib/http/requestValidation.js";
import { notificationId } from "./requestSchema.js";
import { notificationAdminRoute } from "./routeSupport.js";

export const GET = withManagementRoute("notifications.list", async request => {
  if (!await dashboardRole(request)) return managementError("Unauthorized", 401);
  const cursor = optionalIntegerQuery(request, "before", "Invalid cursor");
  return managementJson((await getNotificationsRepo()).inbox(cursor));
});

export const PATCH = notificationAdminRoute("notifications.read", (repo, { id }, now) => {
  repo.markRead(id, now);
  return managementJson({ ok: true });
}, { validate: notificationId });
