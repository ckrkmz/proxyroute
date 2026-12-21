import { severity } from "@/shared/constants/notificationTypes.js";
import { InputError, integer, nullable, optional, string, validateObject } from "@/lib/http/requestValidation.js";

export const invalidNotification = "Invalid notification request";
const id = integer(1);
const thresholdFields = { minRequests: integer(1, 1_000_000), errorPercent: integer(1, 100) };
const webhookFields = {
  kind: value => value === "webhook",
  perMinute: integer(1, 120),
  url: string(2048, 1),
  secret: optional(nullable(string(512))),
  allowInsecureLocal: optional(value => typeof value === "boolean"),
};
const telegramFields = {
  kind: value => value === "telegram",
  perMinute: integer(1, 120),
  token: value => typeof value === "string" && /^\d{1,20}:[\w-]{20,128}$/.test(value),
  chatId: value => typeof value === "string" && /^(?:-?\d{1,20}|@[A-Za-z0-9_]{5,32})$/.test(value),
};
const muteFields = {
  type: optional(nullable(value => typeof value === "string" && (value === "" || Object.hasOwn(severity, value)))),
  target: optional(nullable(value => typeof value === "string" &&
    (value === "" || /^(gateway|backup|data|key:[a-f0-9-]{36,64}|connection:[a-f0-9-]{8,32})$/i.test(value)))),
  minutes: integer(1, 525_600),
};

export const notificationId = body => validateObject(body, { id }, "Invalid notification ID");
export const muteId = body => validateObject(body, { id }, invalidNotification);
export const channelId = body => validateObject(body, { id: string(128, 1) }, invalidNotification);
export const thresholds = body => validateObject(body, thresholdFields, invalidNotification);
export const channel = body => validateObject(body, body.kind === "webhook" ? webhookFields : telegramFields, invalidNotification);
export function mute(body) {
  const input = validateObject(body, muteFields, invalidNotification);
  if (!input.type && !input.target) throw new InputError(invalidNotification);
  return input;
}
