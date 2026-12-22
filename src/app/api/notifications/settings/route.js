import { withAudit } from "@/lib/observability/auditRoute.js";
import { settings, saveThresholds } from "@/lib/notifications/store";
import { managementJson } from "@/lib/http/managementRoute.js";
import { thresholds } from "../requestSchema.js";
import { notificationAdminRoute } from "../routeSupport.js";

export const GET = notificationAdminRoute("notifications.settings.read", (repo, _, now) => managementJson(settings(repo, now)));
const patchHandler = notificationAdminRoute("notifications.settings.write", (repo, body) => {
  saveThresholds(repo, body);
  return managementJson({ ok: true });
}, { validate: thresholds });

export const PATCH = withAudit("notification.settings", patchHandler);
