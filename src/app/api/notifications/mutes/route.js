import { withAudit } from "@/lib/observability/auditRoute.js";
import { addMute } from "@/lib/notifications/store";
import { managementJson } from "@/lib/http/managementRoute.js";
import { mute, muteId } from "../requestSchema.js";
import { notificationAdminRoute } from "../routeSupport.js";

const postHandler = notificationAdminRoute("notifications.mutes.add", (repo, body, now) => {
  addMute(repo, body, now);
  return managementJson({ ok: true }, 201);
}, { validate: mute });
const deleteHandler = notificationAdminRoute("notifications.mutes.delete", (repo, { id }) =>
  managementJson({ ok: !!repo.deleteMute(id) }), { validate: muteId });

export const POST = withAudit("notification.mute.add", postHandler);
export const DELETE = withAudit("notification.mute.delete", deleteHandler);
