import { ERROR_CATEGORY } from "../../../open-sse/config/inferenceErrors.js";
import { logLabel, logText, logTarget, redactLogValue } from "../../../open-sse/utils/logRedaction.cjs";

export { logLabel, logText, logTarget, redactLogValue };

export const BODY_FIELDS = ["request", "providerRequest", "providerResponse", "response"];
const tokenFields = ["prompt_tokens", "completion_tokens", "input_tokens", "output_tokens", "cached_tokens",
  "cache_read_input_tokens", "cache_creation_input_tokens", "reasoning_tokens", "total_tokens"];
const numbers = (obj, keys) => Object.fromEntries(keys.filter(k => Number.isFinite(obj?.[k])).map(k => [k, obj[k]]));
const label = v => typeof v === "string" ? logLabel(v).slice(0, 512) : null;
export function detailMetadata(item) {
  return {
    id: label(item.id), timestamp: label(item.timestamp), provider: label(item.provider), model: label(item.model),
    connectionId: label(item.connectionId), status: label(item.status), latency: numbers(item.latency, ["ttft", "total"]),
    tokens: numbers(item.tokens, tokenFields),
    errorCategory: Object.values(ERROR_CATEGORY).includes(item.errorCategory) ? item.errorCategory : item.status === "error" ? "unknown" : null,
  };
}

export function redactDetails(details) {
  return (details || []).map(record => {
    const d = record ?? {};
    const safe = detailMetadata(d);
    for (const key of BODY_FIELDS) if (Object.hasOwn(d, key)) safe[key] = { redacted: true };
    return safe;
  });
}
