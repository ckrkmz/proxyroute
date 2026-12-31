import { currentInference, noteAttempt, bindInference } from "./requestContext.js";
import { captureRequestTariff } from "./requestTariff.js";
import { observeConnection } from "./providerHealth.js";
import { saveRequestUsage } from "@/lib/usageDb.js";
import { classifyInferenceError } from "open-sse/services/inferenceError.js";

function measureMediaTokens(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || raw.estimated === true) return null;
  const { prompt_tokens: input, completion_tokens: output, total_tokens: total } = raw;
  if (!Number.isSafeInteger(input) || input < 0 || !Number.isSafeInteger(output) || output < 0 ||
      !Number.isSafeInteger(input + output) || (total !== undefined && total !== input + output)) return null;
  return total === undefined ? { ...raw, total_tokens: input + output } : raw;
}

export async function dispatchMedia(core, args, accounting) {
  const trace = currentInference();
  if (!trace && !accounting) return core(args);
  const target = args.modelInfo ?? args;
  const provider = typeof target.provider === "string" ? target.provider : target.provider?.id;
  const model = target.model ?? args.body?.model ?? provider;
  const id = args.credentials?.connectionId ?? null;
  const requestStartTime = Date.now();
  noteAttempt(provider, model, id);

  let tariffEvidence;
  const capture = async (routedModel, started = Date.now()) => {
    tariffEvidence = await captureRequestTariff({
      provider, model, routedModel, requestStartTime: started, products: accounting.products,
    });
  };
  let accepted = false;
  let recorded = false;
  let measurement;
  const record = () => {
    if (!accepted || !measurement || recorded || trace?.usageStarted) return;
    recorded = true;
    return saveRequestUsage({
      provider, model, connectionId: id ?? undefined, apiKey: accounting.apiKey, endpoint: accounting.endpoint,
      status: "success", tariffEvidence, ...measurement,
    }).catch(() => {});
  };
  const onUsage = accounting?.callbackUsage ? bindInference(raw => {
    // JSON callbacks can run before the core returns success. Streaming callbacks
    // run while the response is being consumed and carry this attempt's evidence.
    const tokens = measureMediaTokens(raw);
    if (tokens && !measurement) measurement = { tokens, usageKind: "reported", usageReported: true };
    return record();
  }) : args.onUsage && bindInference(args.onUsage);
  if (accounting) await capture(accounting.routedModel ?? model, requestStartTime);
  const coreArgs = accounting?.callbackUsage ? { ...args, onUsage, onRoutedModel: capture }
    : onUsage ? { ...args, onUsage } : args;
  const result = await core(coreArgs);
  if (trace) {
    trace.failure = result.success ? null : classifyInferenceError({
      status: result.status, body: result.requestScoped ? undefined : result.error, headers: result.response?.headers,
    });
  }
  if (accounting && result.success && result.response?.ok) {
    accepted = true;
    if (!measurement) {
      const { usage, usageKind } = result;
      const measure = accounting.measure ?? measureMediaTokens;
      const tokens = usageKind === undefined || usageKind === "reported" ? measure(usage) : usage;
      // Storage represents invalid measurements as unknown and excludes their counters.
      const kind = usageKind === "invalid" || (usageKind === "reported" && !tokens)
        ? "unknown" : usageKind ?? (tokens ? "reported" : null);
      if (kind) measurement = { tokens, usageKind: kind, usageReported: kind === "reported" || kind === "partial" };
    }
    await record();
  }
  if (trace && !result.requestScoped) await observeConnection(id, trace.failure);
  return result;
}
