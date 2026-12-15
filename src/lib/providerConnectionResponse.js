import { isDeepStrictEqual } from "node:util";
import { AI_PROVIDERS } from "@/shared/constants/providers";
import { maskUrlUserinfo, restoreUrlUserinfo, METADATA_URL_KEY } from "./secretMasking.js";

const secretKeys = new Set(["apikey", "storagestate", "cookiejar", "cookieheader", "sessionkey", "opendesigncontrolkey", "secretaccesskey"]);
const secretKeySuffix = /(?:secret|token|password|cookies?|privatekey)$/;

function isPlainObject(value) {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function sanitizeProviderSpecificData(value) {
  if (Array.isArray(value)) return value.map(sanitizeProviderSpecificData);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => {
      const normalized = key.toLowerCase().replace(/[_-]/g, "");
      return !secretKeys.has(normalized) && !secretKeySuffix.test(normalized);
    })
    .map(([key, field]) => [key, METADATA_URL_KEY.test(key) && typeof field === "string"
      ? maskUrlUserinfo(field) : sanitizeProviderSpecificData(field)]));
}

export function mergeProviderSpecificData(stored, incoming) {
  const previous = isPlainObject(stored) ? stored : {};
  return {
    ...previous,
    ...Object.fromEntries(Object.entries(incoming || {}).map(([key, value]) => {
      const oldValue = Object.hasOwn(previous, key) ? previous[key] : undefined;
      if (METADATA_URL_KEY.test(key)) {
        return [key, restoreUrlUserinfo(value, oldValue)];
      }
      if (isPlainObject(value) && isPlainObject(oldValue)) {
        return [key, mergeProviderSpecificData(oldValue, value)];
      }
      // An unchanged array may have redacted fields. A changed array replaces
      // the old one; stored credentials must not move to a different entry.
      if (Array.isArray(value) && Array.isArray(oldValue) &&
          isDeepStrictEqual(value, sanitizeProviderSpecificData(oldValue))) {
        return [key, oldValue];
      }
      return [key, value];
    })),
  };
}

export function usesAwsCredentialForm(provider) {
  return AI_PROVIDERS[provider]?.credentialForm === "aws";
}

export function toProviderConnectionResponse(connection) {
  return sanitizeProviderSpecificData(connection);
}
