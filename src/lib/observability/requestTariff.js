import { captureUsageTariff } from "@/lib/usageDb.js";
import { currentInference } from "./requestContext.js";

const requestTariffs = new WeakMap();
const MAX_ATTEMPT_PRODUCTS = 32;

export async function captureRequestTariff({
  provider, model, pricingModel = model, routedModel = model, requestStartTime = Date.now(), products,
}) {
  const inference = currentInference();
  const key = JSON.stringify([provider, pricingModel, routedModel]);
  if (inference) {
    products = requestTariffs.get(inference);
    if (!products) requestTariffs.set(inference, products = new Map());
  }
  // Keep absence and failed reads sticky across retries as well as priced results.
  let captured = products?.get(key);
  if (!captured) {
    const startedAt = products?.size ? requestStartTime : inference?.startedAt ?? requestStartTime;
    const pricingAt = new Date(startedAt).toJSON();
    captured = (async () => {
      let tariff = {};
      if (!products || products.size < MAX_ATTEMPT_PRODUCTS) {
        try { tariff = await captureUsageTariff(provider, pricingModel, routedModel); }
        catch { /* The upstream request can proceed with unverified usage cost. */ }
      }
      return Object.freeze({
        provider, model, pricingModel, routedModel, pricingAt,
        select: tariff?.select, tariffProofRevision: tariff?.tariffProofRevision,
      });
    })();
    if (products && products.size < MAX_ATTEMPT_PRODUCTS) products.set(key, captured);
  }
  const evidence = await captured;
  if (inference) inference.tariffEvidence = evidence;
  return evidence;
}
