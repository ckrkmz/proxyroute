import { translate } from "@/i18n/runtime";

export const rateFields = {
  input: "Input",
  output: "Output",
  cached: "Cache read",
  cache_creation: "Cache write",
  cache_creation_1h: "1-hour cache write",
  reasoning: "Reasoning",
};

export const sourceNames = {
  user: "Custom",
  litellm: "LiteLLM",
  "models.dev": "models.dev",
  snapshot: "Bundled",
  default: "Built-in",
};

export const accessRequired = "Administrator access required.";
export const denied = status => status === 401 || status === 403;
export const modelKey = ({ provider, model }) => JSON.stringify([provider, model]);
export const number = (value, locale) => Number.isFinite(value) ? value.toLocaleString(locale) : translate("Unknown");

export function money(value, locale) {
  if (!Number.isFinite(value)) return translate("Unknown");
  // Use scientific notation when the shortest decimal needs more fractional
  // digits than standard notation can display across supported Intl versions.
  // Twelve significant digits keep every published rate and drop binary noise.
  const [coefficient, exponent = "0"] = String(Number(value.toPrecision(12))).split("e");
  const fractionalDigits = (coefficient.split(".")[1]?.length ?? 0) - Number(exponent);
  return value.toLocaleString(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: 2,
    maximumFractionDigits: fractionalDigits > 20 ? 16 : Math.max(2, fractionalDigits),
    notation: fractionalDigits > 20 ? "scientific" : "standard",
  });
}

const calendarDay = /^\d{4}-\d{2}-\d{2}$/;
const isoTimestamp = /^\d{4}-\d{2}-\d{2}T/;

// Recorded costs are sums, so digits beyond a millionth of a dollar carry no
// meaning unless the whole amount is that small.
export function costMoney(value, locale) {
  if (!Number.isFinite(value)) return "Unknown";
  return money(Number(Math.abs(value) < 0.01 ? value.toPrecision(6) : value.toFixed(6)), locale);
}

export function date(value, locale) {
  if (typeof value !== "string") return "—";
  const dayOnly = calendarDay.test(value);
  if (!dayOnly && !isoTimestamp.test(value)) return "—";
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return "—";
  if (dayOnly) {
    if (parsed.toISOString().slice(0, 10) !== value) return "—";
    return parsed.toLocaleDateString(locale, { dateStyle: "medium", timeZone: "UTC" });
  }
  return parsed.toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
}

export function versionLabel(value, locale) {
  if (typeof value === "number") return number(value, locale);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value).toLocaleString(locale);
  return typeof value === "string" && (calendarDay.test(value) || isoTimestamp.test(value)) ? date(value, locale) : value;
}
