import { withAudit } from "@/lib/observability/auditRoute.js";
import { addChannel } from "@/lib/notifications/store";
import { managementError, managementJson } from "@/lib/http/managementRoute.js";
import { channel, channelId, invalidNotification } from "../requestSchema.js";
import { notificationAdminRoute } from "../routeSupport.js";

const postHandler = notificationAdminRoute("notifications.channels.add", async (repo, body) => {
  try {
    return managementJson({ id: await addChannel(repo, body) }, 201);
  } catch {
    // Destination validation and DNS can fail with details that are not public.
    return managementError(invalidNotification, 400);
  }
}, { validate: channel, action: "notification.channel.add" });
const deleteHandler = notificationAdminRoute("notifications.channels.delete", (repo, { id }) =>
  repo.deleteChannel(id) ? managementJson({ ok: true }) : managementJson({ ok: false }, 404),
{ validate: channelId, action: "notification.channel.delete" });

export const POST = withAudit("notification.channel.add", postHandler);
export const DELETE = withAudit("notification.channel.delete", deleteHandler);
