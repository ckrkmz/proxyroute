import { saveRequestUsage } from "@/lib/usageDb.js";
import { captureRequestTariff } from "@/lib/observability/requestTariff.js";
import { currentInference } from "@/lib/observability/requestContext.js";
import { parseSuffix } from "../../translator/concerns/thinkingUnified.js";
import { canonicalizeUsage, extractUsage } from "../../utils/usageTracking.js";

const OPTIONAL_PARAMS = [
  "temperature", "top_p", "top_k",
  "max_tokens", "max_completion_tokens",
  "thinking", "reasoning", "enable_thinking",
  "presence_penalty", "frequency_penalty",
  "seed", "stop", "tools", "tool_choice",
  "response_format", "prediction", "store", "metadata",
  "n", "logprobs", "top_logprobs", "logit_bias",
  "user", "parallel_tool_calls"
];

export function extractRequestConfig(body, stream) {
  const config = { messages: body.messages || [], model: body.model, stream };
  for (const param of OPTIONAL_PARAMS) {
    if (body[param] !== undefined) config[param] = body[param];
  }
  return config;
}

export function extractUsageFromResponse(responseBody) {
  return extractUsage(responseBody);
}

export function buildRequestDetail(base, overrides = {}) {
  return {
    provider: base.provider || "unknown",
    model: base.model || "unknown",
    connectionId: base.connectionId || undefined,
    timestamp: new Date().toISOString(),
    latency: base.latency || { ttft: 0, total: 0 },
    tokens: base.tokens || { prompt_tokens: 0, completion_tokens: 0 },
    request: base.request,
    providerRequest: base.providerRequest || null,
    providerResponse: base.providerResponse || null,
    response: base.response || {},
    pxpipe: base.pxpipe || undefined,
    status: base.status || "success",
    errorCategory: base.errorCategory,
    ...overrides
  };
}

// Build the "done" summary: duration, ttft, in/out tokens with cache breakdown
export function formatDoneLine({ usage, latency }) {
  const u = canonicalizeUsage(usage) || usage || {};
  const inTok = u.prompt_tokens ?? u.input_tokens ?? 0;
  const outTok = u.completion_tokens ?? u.output_tokens ?? 0;
  const cacheRead = u.cached_tokens ?? u.cache_read_input_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
  const cacheCreate = u.cache_creation_input_tokens ?? 0;
  let inStr = `IN ${inTok}`;
  if (cacheRead || cacheCreate) {
    const parts = [];
    if (cacheRead) parts.push(`↻${cacheRead}`);
    if (cacheCreate) parts.push(`+${cacheCreate}`);
    inStr += ` (CACHE ${parts.join(" ")})`;
  }
  const ttftStr = latency?.ttft ? ` · TTFT ${latency.ttft}ms` : "";
  return `DONE ${latency?.total ?? 0}ms${ttftStr} · ${inStr} · OUT ${outTok}`;
}

// Only normalize spacing around a recognized thinking suffix in the pricing key.
function pricingModelFor(model) {
  if (!parseSuffix(model).override) return model;
  const start = model.lastIndexOf("(");
  return model.slice(0, start).trimEnd() + model.slice(start).trimEnd();
}

export function captureChatTariff(provider, model, routedModel, requestStartTime) {
  return captureRequestTariff({ provider, model, pricingModel: pricingModelFor(model), routedModel, requestStartTime });
}

export function saveUsageStats({
  provider, model, routedModel, tokens, usageKind, serviceTier, resolvedModel, finalBody, translatedBody,
  connectionId, apiKey, endpoint, requestStartTime, tariffEvidence, ttftMs = null,
}) {
  // The inference wrapper or another accounting owner may already have saved
  // this request. saveRequestUsage claims it synchronously through usageTrace.
  const inference = currentInference();
  if (inference?.usageStarted) return;

  // A retry may start after the tariff changed. Keep the original request clock.
  const startedAt = inference?.startedAt ?? requestStartTime;
  const pricingAt = Number.isFinite(startedAt) ? new Date(startedAt).toJSON() : null;

  const normalized = canonicalizeUsage(tokens);
  const kind = usageKind ?? (!normalized ? "missing" : tokens.estimated ? "estimated" : "reported");
  const upstreamModel = resolvedModel ?? finalBody?.model ?? translatedBody?.model;
  const pricingModel = pricingModelFor(model);
  return saveRequestUsage({
    provider: provider || "unknown",
    model: model || "unknown",
    // Keep the selected product intact even when the provider reports a different name.
    ...(pricingModel && { pricingModel }),
    ...(routedModel && routedModel !== pricingModel && { routedModel }),
    ...(pricingAt && { pricingAt }),
    ...(tariffEvidence && { tariffEvidence }),
    tokens: normalized,
    usageReported: kind === "reported" || kind === "partial",
    usageKind: kind,
    serviceTier: serviceTier ?? null,
    ...(upstreamModel && upstreamModel !== model && { resolvedModel: upstreamModel }),
    timestamp: new Date().toISOString(),
    connectionId: connectionId || undefined,
    apiKey: apiKey || undefined,
    endpoint: endpoint || null,
    ...(ttftMs != null ? { ttftMs } : {}),
  }).catch(() => {});
}
