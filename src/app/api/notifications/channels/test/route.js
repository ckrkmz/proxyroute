import { testChannel } from "@/lib/notifications/store";
import { managementJson } from "@/lib/http/managementRoute.js";
import { channelId } from "../../requestSchema.js";
import { notificationAdminRoute } from "../../routeSupport.js";

export const POST = notificationAdminRoute("notifications.channels.test", async (repo, { id }, now) => {
  const status = await testChannel(repo, id, now);
  return managementJson({ ok: status === 200 }, status);
}, { validate: channelId, action: "notification.channel.test" });
