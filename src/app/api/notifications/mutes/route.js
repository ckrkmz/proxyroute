import { addMute } from "@/lib/notifications/store";
import { managementJson } from "@/lib/http/managementRoute.js";
import { mute, muteId } from "../requestSchema.js";
import { notificationAdminRoute } from "../routeSupport.js";

export const POST = notificationAdminRoute("notifications.mutes.add", (repo, body, now) => {
  addMute(repo, body, now);
  return managementJson({ ok: true }, 201);
}, { validate: mute });
export const DELETE = notificationAdminRoute("notifications.mutes.delete", (repo, { id }) =>
  managementJson({ ok: !!repo.deleteMute(id) }), { validate: muteId });
