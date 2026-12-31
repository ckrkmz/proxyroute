import { isDeepStrictEqual } from "node:util";
import { calculateCostFromTokens, ratesForPrompt } from "../../../../open-sse/providers/pricing.js";
import { RATE_NAMES, TOKENS_PER_MILLION, hasBaseRates, rateFields } from "../../../../open-sse/providers/pricingRates.js";
import { resolveUsageTariff } from "../../../../open-sse/providers/usageTariff.js";
import { catalogModelIds, catalogRateHit, pricingTarget, isModelId, SUBSCRIPTION_PROVIDERS } from "../../../../open-sse/providers/catalogPricing.js";
import { parseJson } from "../helpers/jsonCol.js";

const count = value => Number.isSafeInteger(value) && value >= 0;
const recognizedKinds = new Set(["reported", "missing", "partial", "estimated", "unknown"]);
const UTC_MILLISECONDS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

export function isCanonicalPricingInstant(value) {
  if (typeof value !== "string" || !UTC_MILLISECONDS.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(+date) && date.toISOString() === value;
}

export function validPricingModel(model) {
  return typeof model === "string" && model.length <= 256 && isModelId(model) &&
    !model.includes("\\") && !/^(?:[a-z]:|~)\//i.test(model);
}

export const REQUEST_TARIFF_BASIS = "request-v1";

export function usagePricingBasis(entry, evidence, resolvedModel) {
  const pricingModel = evidence.pricingModel === undefined ? undefined
    : validPricingModel(evidence.pricingModel) ? evidence.pricingModel : null;
  const pricingAt = evidence.pricingAt === undefined ? undefined
    : isCanonicalPricingInstant(evidence.pricingAt) && (evidence.tariffBasis === REQUEST_TARIFF_BASIS ||
      Date.parse(evidence.pricingAt) <= Date.parse(entry.timestamp))
      ? evidence.pricingAt : null;
  const model = pricingModel === undefined ? resolvedModel ?? entry.model : pricingModel;
  const routedModel = evidence.routedModel !== model && validPricingModel(evidence.routedModel)
    ? evidence.routedModel : undefined;
  const at = pricingAt === undefined ? entry.timestamp : pricingAt;
  return { pricingModel, pricingAt, model, routedModel, at, valid: validPricingModel(model) && Number.isFinite(Date.parse(at)) };
}

/** Both identities share the provider, request time and service tier of the caller. */
export function selectUsageTariff(model, routedModel, customFor, sourceFor) {
  if (!validPricingModel(model)) return null;
  const fallback = routedModel !== model && validPricingModel(routedModel) ? routedModel : null;
  for (const lookup of [customFor, sourceFor]) {
    const selected = lookup(model);
    if (selected?.blocked) return null;
    if (selected?.rates) return selected;
    if (fallback) {
      const routed = lookup(fallback);
      if (routed?.blocked) return null;
      if (routed?.rates) return routed;
    }
  }
  return null;
}

export const CUSTOM_PRICING_HISTORY = "pricingHistory";
export const customPricingHistoryKey = (provider, model) => JSON.stringify([provider, model]);

export function readCustomPricingHistory(db, provider, model) {
  const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?",
    [CUSTOM_PRICING_HISTORY, customPricingHistoryKey(provider, model)]);
  const changes = parseJson(row?.value, []);
  return Array.isArray(changes) ? changes : [];
}

export function currentCustomRates(models, model) {
  return models && Object.hasOwn(models, model) ? models[model] ?? null : null;
}

const withoutDate = ({ updatedAt: _updatedAt, ...rates }) => rates;
export function customRatesEqual(left, right) {
  if (left === right) return true;
  return left != null && right != null && isDeepStrictEqual(withoutDate(left), withoutDate(right));
}

export function customUpdatedAt(rates) {
  const value = rates?.updatedAt;
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d))?$/.test(value)) return null;
  const date = new Date(value);
  const day = new Date(value.slice(0, 10));
  return Number.isFinite(+date) && Number.isFinite(+day) && day.toISOString().startsWith(value.slice(0, 10))
    ? date.toISOString() : null;
}

// Project legacy pricing-only edits onto the timeline. The preceding closed
// intervals are still usable. An undated edit or removal leaves the open
// interval unproven for reconciliation.
export function customPricingTimeline(changes, current) {
  const last = changes.at(-1);
  if (customRatesEqual(last?.rates ?? null, current)) return changes;
  const at = customUpdatedAt(current);
  if (at) {
    const earlier = changes.filter(change => change.at === null || change.at < at);
    return [...(changes.length ? earlier : [{ at: null, rates: null, uncertain: true }]), { at, rates: current }];
  }
  return [...changes.slice(0, -1), { at: last?.at ?? null, rates: current, uncertain: true }];
}

/** Resolve the exact custom product for a current read, initial write or pending row. */
export function resolveCustomUsageTariff(db, provider, model, userModels, options) {
  if (options.excludeCustom || !validPricingModel(model)) return null;
  const current = currentCustomRates(userModels, model);
  const changes = customPricingTimeline(readCustomPricingHistory(db, provider, model), current);
  const at = options.customTime === "current" ? null : new Date(options.at).toISOString();
  const idx = at === null ? changes.length - 1 : changes.findLastIndex(change => change.at === null || change.at <= at);
  const interval = changes[idx];
  if (!interval) return null;
  if (interval.uncertain && options.customTime === "pending") return { blocked: true };
  if (!interval.rates) return null;
  const tariff = resolveUsageTariff(provider, model, { [model]: interval.rates }, null, options);
  if (!tariff.rates) return null;
  const from = interval.uncertain ? null : interval.at;
  const pricing = { ...tariff.pricing, version: from ?? "legacy", validFrom: from, validTo: changes[idx + 1]?.at ?? null };
  if (from) pricing.updatedAt = from;
  else delete pricing.updatedAt;
  return { ...tariff, pricing };
}

export function measuredComponents(tokens) {
  if (tokens?.estimated === true) return null;
  const input = tokens?.prompt_tokens ?? tokens?.input_tokens;
  const output = tokens?.completion_tokens ?? tokens?.output_tokens;
  const cached = tokens?.cached_tokens ?? tokens?.cache_read_input_tokens ?? 0;
  const writes = tokens?.cache_creation_input_tokens ?? 0;
  const oneHour = tokens?.cache_creation_1h_input_tokens ?? 0;
  const reasoning = tokens?.reasoning_tokens ?? 0;
  if (![input, output, cached, writes, oneHour, reasoning].every(count) ||
      !count(input + output) || cached + writes > input || oneHour > writes || reasoning > output ||
      (tokens.total_tokens != null && tokens.total_tokens !== input + output)) return null;
  return {
    input: input - cached - writes, output: output - reasoning, cached,
    cache_creation: writes - oneHour, cache_creation_1h: oneHour, reasoning,
  };
}

function selectedPricing(tariff, prompt, serviceTier) {
  const rates = ratesForPrompt(tariff.rates, prompt, { serviceTier: tariff.pricing.serviceTier ? undefined : serviceTier });
  return {
    ...tariff.pricing,
    ...(hasBaseRates(rates) && { rates: rateFields(rates, RATE_NAMES) }),
    ...(rates?.above != null && { contextAbove: rates.above }),
    ...(count(prompt) && { promptTokens: prompt }),
  };
}

export function priceMeasuredUsage(tokens, tariff, serviceTier) {
  const components = measuredComponents(tokens);
  const prompt = tokens?.prompt_tokens ?? tokens?.input_tokens;
  const pricing = selectedPricing(tariff, prompt, serviceTier);
  if (!components) return { cost: 0, costStatus: "partial", pricing };
  if (!Object.values(components).some(Boolean)) return { cost: 0, costStatus: "zero", pricing };
  if (!pricing.rates) return { cost: 0, costStatus: "pending", pricing };

  const { rates } = pricing;
  // Reasoning remains output when the tariff doesn't list a separate rate.
  const applicable = { ...rates, reasoning: rates.reasoning ?? rates.output };
  let amount = 0;
  for (const [component, quantity] of Object.entries(components)) {
    if (quantity === 0) continue;
    if (applicable[component] === undefined) return { cost: 0, costStatus: "pending", pricing };
    amount += quantity * applicable[component];
  }
  if (!Number.isFinite(amount)) return { cost: 0, costStatus: "pending", pricing };
  const costStatus = amount > 0 ? "priced" : Object.values(rates).every(rate => rate === 0) ? "free" : "zero";
  return { cost: amount / TOKENS_PER_MILLION, costStatus, pricing };
}

export function usageMeasurement(entry) {
  const kind = entry.usageKind ?? entry.meta?.usageKind;
  const usageKind = entry.tokens?.estimated === true ? "estimated" : recognizedKinds.has(kind) ? kind
    : entry.tokens ? "unknown" : "missing";
  const usageReported = entry.usageReported ?? entry.meta?.usageReported ??
    (usageKind === "reported" || usageKind === "partial" || (usageKind === "unknown" && !!entry.tokens));
  return {
    usageKind,
    usageReported,
    serviceTier: entry.serviceTier ?? entry.meta?.serviceTier ?? null,
    requestedModel: entry.model ?? null,
    resolvedModel: entry.resolvedModel ?? entry.meta?.resolvedModel ?? entry.model ?? null,
  };
}

export function priceUsageEntry(entry, measurement, tariff, model = measurement.resolvedModel) {
  const { usageKind, usageReported, serviceTier } = measurement;
  const tokens = entry.tokens;
  const prompt = tokens?.prompt_tokens ?? tokens?.input_tokens;
  if (entry.settledCost != null) {
    return { cost: entry.settledCost, costStatus: entry.settledCost > 0 ? "priced" : "zero", pricing: {
      ...selectedPricing(tariff, prompt, serviceTier), settled: true,
    } };
  }
  const pricing = {
    ...tariff.pricing,
    ...(SUBSCRIPTION_PROVIDERS.has(entry.provider) && { apiEquivalent: true }),
  };
  const resolved = { ...tariff, pricing };
  if (usageKind === "reported" && usageReported === true) {
    const result = priceMeasuredUsage(tokens, resolved, serviceTier);
    if (result.costStatus === "pending" && (pricing.source === "user" || !isModelId(model) ||
        !isModelId(entry.provider) || entry.provider.includes("/"))) result.costStatus = "unknown";
    return result;
  }
  const selected = selectedPricing(resolved, prompt, serviceTier);
  if (usageKind === "unknown" && usageReported && selected.rates) {
    // Older writers did not carry a measurement classification. Keep their
    // established accounting behavior and exclude them from reconciliation.
    const cost = calculateCostFromTokens(tokens, selected.rates);
    const free = Object.values(selected.rates).every(rate => rate === 0);
    return { cost, costStatus: cost > 0 ? "priced" : free ? "free" : "unknown", pricing: selected };
  }
  const costStatus = usageKind === "reported" ? "unknown" : usageKind;
  return { cost: 0, costStatus, pricing: selected };
}

export const VERSION_AT = `
  SELECT * FROM tariffVersions
  WHERE source = ? AND provider = ? AND model = ? AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?)
  ORDER BY effectiveFrom DESC, version DESC LIMIT 1
`;

export const EXPLICIT_TARIFF_DATES = "tariffEffectiveFrom";
export const TARIFF_PROOF_REVISION = "tariffProofRevision";

export function tariffProofRevision(db, version) {
  const row = db.get("SELECT value FROM kv WHERE scope = ? AND key = ?",
    [EXPLICIT_TARIFF_DATES, String(version.version)]);
  const proof = parseJson(row?.value, null);
  return proof?.effectiveFrom === version.effectiveFrom && Number.isSafeInteger(proof.revision) && proof.revision > 0
    ? proof.revision : null;
}

/** Read relevant source rows once, then choose a service tier if one is known. */
export function readHistoricalTariffs(db, provider, model, options, findTariffAtSync) {
  const target = pricingTarget(provider, model);
  if (!target || !Number.isFinite(Date.parse(options.at))) return null;
  const requestedAt = new Date(options.at).toISOString();
  const sources = target.kind === "gateway" ? ["models.dev", "litellm"] : ["litellm", "models.dev"];
  const entries = sources.map(source => {
    const at = options.sourceTimes?.get(source) ?? requestedAt;
    const rows = Object.create(null);
    const versions = new Map();
    const read = id => {
      if (versions.has(id)) return;
      const saved = findTariffAtSync(db, source, target.provider, id, at);
      if (!saved) return;
      versions.set(id, saved);
      rows[id] = saved.rates;
    };
    read(model);
    if (!versions.size && model.includes("/") && target.kind === "vendor") {
      read(model.slice(model.indexOf("/") + 1));
    } else if (!versions.size && !model.includes("/")) {
      const suffix = `/${model}`;
      for (const { model: id } of db.all(`SELECT DISTINCT model FROM tariffVersions
        WHERE source = ? AND provider = ? AND substr(model, -length(?)) = ?
          AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?)`,
        [source, target.provider, suffix, suffix, at, at])) read(id);
    }
    const table = { providers: { [target.provider]: rows } };
    const ids = catalogModelIds(table, target, model);
    if (ids.length === 1 && typeof rows[ids[0]]?.aliasOf === "string") read(rows[ids[0]].aliasOf);
    for (const row of Object.values(rows)) options.observeSchedule?.(row);
    return { ids, source, versions, table };
  });

  const exact = entries.filter(entry => entry.ids.includes(model));
  const candidates = exact.length ? exact : entries;
  if (target.kind === "gateway" && new Set(candidates.flatMap(entry => entry.ids)).size > 1) return null;
  return serviceTier => {
    const tierOptions = { serviceTier };
    for (const { ids, source, versions, table } of candidates) {
      if (ids.length > 1) return null;
      const hit = catalogRateHit(table, target, ids[0], tierOptions);
      if (!hit) continue;
      const saved = versions.get(hit.model);
      const alias = versions.get(ids[0]);
      if (options.explicitSourceOnly) {
        const cutoff = options.tariffProofRevision;
        const rateProof = tariffProofRevision(db, saved);
        const aliasProof = alias === saved ? rateProof : tariffProofRevision(db, alias);
        if (!Number.isSafeInteger(cutoff) || cutoff < 0 || !rateProof || !aliasProof ||
          Math.max(rateProof, aliasProof) <= cutoff) continue;
      }
      const validFrom = saved.effectiveFrom > alias.effectiveFrom ? saved.effectiveFrom : alias.effectiveFrom;
      const validTo = [saved.effectiveTo, alias.effectiveTo].filter(Boolean).sort()[0] ?? null;
      const tariff = resolveUsageTariff(provider, model, null, {
        ...hit, source, version: String(saved.version), validFrom, validTo,
      }, tierOptions);
      return { ...tariff, exactProduct: exact.length > 0, pricing: { ...tariff.pricing, tariffVersion: saved.version } };
    }
    return null;
  };
}

/** Use published intervals and the same provider/variant rules as the catalog reader. */
export function resolveHistoricalTariff(db, provider, model, options, findTariffAtSync) {
  return readHistoricalTariffs(db, provider, model, options, findTariffAtSync)?.(options.serviceTier) ?? null;
}
