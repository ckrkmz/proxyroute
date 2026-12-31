import { createHash, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { getAdapter } from "../driver.js";
import { parseJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import {
  CUSTOM_PRICING_HISTORY, currentCustomRates, customPricingHistoryKey, customPricingTimeline,
  customRatesEqual, customUpdatedAt, readCustomPricingHistory, readHistoricalTariffs, resolveCustomUsageTariff, resolveHistoricalTariff,
  selectUsageTariff, TARIFF_PROOF_REVISION, validPricingModel,
} from "./usagePricing.js";
import { catalogRateHit } from "open-sse/providers/catalogPricing.js";
import { getCatalogPricing, LITELLM_PRICING_FILE, PRICING_FILE } from "open-sse/providers/catalogPricingFile.js";
import { createCatalogPricingReader } from "open-sse/providers/catalogPricingReader.js";
import { createUsageTariffResolver, resolveUsageTariff } from "open-sse/providers/usageTariff.js";
import { findActiveTariffAtSync, findCurrentTariff, findTariffAtSync, tariffRatesEqual } from "./tariffHistoryRepo.js";

const pricingKv = makeKv("pricing");
const pricingHistory = makeKv(CUSTOM_PRICING_HISTORY);
const pricingRevision = makeKv("pricingRevision");
const resolveTariff = createUsageTariffResolver(getCatalogPricing);
const CACHE_TTL_MS = 5000;
const MAX_SERVICE_TIERS = 32;
const MAX_CONTEXT_TIERS = 64;
const rateDigest = rates => createHash("sha256").update(JSON.stringify(rates)).digest("hex");
// Discover named tiers from each mirror, including tiers hidden by another
// source's default rate. Selection still uses the normal combined reader.
let mirrorSchedules;

let cache = { value: null, expiresAt: 0 };

export function invalidatePricingCache() {
  cache = { value: null, expiresAt: 0 };
}

async function getUserPricing() {
  const providers = await pricingKv.getAll();
  // Keep the editable /api/pricing contract numeric-only.
  for (const models of Object.values(providers)) {
    for (const rates of Object.values(models)) delete rates.updatedAt;
  }
  return providers;
}

export async function getPricing() {
  const now = Date.now();
  if (cache.value && cache.expiresAt > now) return cache.value;

  const userPricing = await getUserPricing();
  const { PROVIDER_PRICING } = await import("open-sse/providers/pricing.js");
  const merged = {};

  for (const [provider, models] of Object.entries(PROVIDER_PRICING)) {
    merged[provider] = { ...models };
    if (userPricing[provider]) {
      for (const [model, pricing] of Object.entries(userPricing[provider])) {
        merged[provider][model] = merged[provider][model]
          ? { ...merged[provider][model], ...pricing }
          : pricing;
      }
    }
  }

  for (const [provider, models] of Object.entries(userPricing)) {
    if (!merged[provider]) {
      merged[provider] = { ...models };
    } else {
      for (const [model, pricing] of Object.entries(models)) {
        if (!merged[provider][model]) merged[provider][model] = pricing;
      }
    }
  }

  cache = { value: merged, expiresAt: now + CACHE_TTL_MS };
  return merged;
}

export async function getPricingForModel(provider, model) {
  if (!provider && model) {
    const { getPricingForModel: resolveConst } = await import("open-sse/providers/pricing.js");
    return resolveConst(provider, model);
  }
  return (await getUsageTariff(provider, model)).rates;
}

export async function getUsageTariff(provider, model, options) {
  if (options?.at) return getUsageTariffAt(await getAdapter(), provider, model, options);
  if (provider && model && !options?.excludeCustom) {
    const db = await getAdapter();
    const custom = db.transaction(() => resolveCustomUsageTariff(db, provider, model, pricingKv.read(db, provider),
      { ...options, customTime: "current" }));
    if (custom) return custom;
  }
  const tariff = resolveTariff(provider, model, null, options);
  const { source, ref, kind } = tariff.pricing;
  if ((source !== "litellm" && source !== "models.dev") || typeof ref !== "string") return tariff;

  const separator = ref.indexOf("/");
  if (separator < 1) return tariff;
  const refProvider = ref.slice(0, separator);
  const refModel = ref.slice(separator + 1);
  const saved = await findCurrentTariff(source, refProvider, refModel);
  if (!saved) return tariff;
  const stored = { providers: { [refProvider]: { [refModel]: saved.rates } } };
  const hit = catalogRateHit(stored, { provider: refProvider, kind }, refModel, options);
  if (!hit || !tariffRatesEqual(hit.rates, tariff.rates)) return tariff;
  return { ...tariff, pricing: { ...tariff.pricing, tariffVersion: saved.version } };
}

/** Price at an explicit time, using the caller's SQLite snapshot when supplied. */
export function getUsageTariffAt(db, provider, model, options) {
  const at = Date.parse(options.at);
  if (!provider || !model || !Number.isFinite(at)) return resolveUsageTariff(provider, model, null, null, options);
  const userModels = options.excludeCustom ? null : pricingKv.read(db, provider);
  const customFor = product => resolveCustomUsageTariff(db, provider, product, userModels, options);
  return selectUsageTariff(model, options.routedModel, customFor,
    product => getSourceTariffAt(db, provider, product, options, at))
    ?? resolveUsageTariff(provider, model, null, null, options);
}

function getSourceTariffAt(db, provider, model, options, at) {
  const historical = getHistoricalUsageTariff(db, provider, model, options);
  if (historical || options.historicalOnly) return historical;
  return getMirrorTariffAt(db, resolveTariff(provider, model, null, options), at);
}

function getMirrorTariffAt(db, fallback, at, captured = false) {
  if (!fallback?.rates) return null;
  const from = fallback.pricing.validFrom ?? fallback.pricing.syncedAt;
  const until = fallback.pricing.validTo;
  if (from && (Date.parse(from) <= at || (captured && !fallback.pricing.validFrom)) &&
    (!until || Date.parse(until) > at)) {
    const { source, ref } = fallback.pricing;
    // A catalog file can survive withdrawal or a failed mirror write.
    // When SQLite owns this identity, its interval is authoritative.
    const separator = ref.indexOf("/");
    if (!db.get(`SELECT 1 FROM tariffVersions WHERE source = ? AND provider = ? AND model = ? LIMIT 1`,
      [source === "snapshot" ? "models.dev" : source, ref.slice(0, separator), ref.slice(separator + 1)])) {
      return { ...fallback, pricing: { ...fallback.pricing, validFrom: new Date(from).toISOString() } };
    }
  }
  return null;
}

/** Current applied tariff and, for a custom override, its independent source rate. */
export async function getPricingTariffs(provider, model, { serviceTier = null, routedModel } = {}) {
  const db = await getAdapter();
  const options = { serviceTier, routedModel, at: new Date().toISOString(), customTime: "current" };
  return db.transaction(() => {
    const applied = getUsageTariffAt(db, provider, model, options);
    const underlying = applied.pricing.source === "user"
      ? getUsageTariffAt(db, provider, model, { ...options, excludeCustom: true })
      : applied;
    return { applied, underlying };
  });
}

export function getHistoricalUsageTariff(db, provider, model, options) {
  return resolveHistoricalTariff(db, provider, model, options, findTariffAtSync);
}

function readCustomSchedule(db, provider, model, models) {
  const rates = currentCustomRates(models, model);
  if (!rates) return null;
  const digest = rateDigest(rates);
  const revision = pricingRevision.read(db, customPricingHistoryKey(provider, model));
  const version = revision?.digest === digest ? revision.version : digest;
  return { rates, version, validFrom: customUpdatedAt(rates) };
}

function mirrorStamp() {
  return [PRICING_FILE, LITELLM_PRICING_FILE].map(file => {
    const stat = statSync(file, { throwIfNoEntry: false });
    return stat ? [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":") : "";
  }).join("/");
}

/** Freeze the two routed identities' rate choices in a short local read. */
export async function captureUsageTariff(provider, model, routedModel) {
  const unpriced = resolveUsageTariff(provider, model, null, null);
  if (!validPricingModel(provider) || provider.includes("/") || !validPricingModel(model)) return {};
  const db = await getAdapter();
  const at = new Date().toISOString();
  const instant = Date.parse(at);
  mirrorSchedules ??= [[PRICING_FILE], [null, LITELLM_PRICING_FILE], []]
    .map(files => createCatalogPricingReader(...files).getCatalogPricing);
  const products = new Set([model, routedModel].filter(validPricingModel));
  const tiers = new Set([null, "default", "standard", "ON_DEMAND", "on_demand"]);
  const observeSchedule = rates => {
    for (const tier of Object.keys(rates?.serviceTiers ?? {})) {
      if (tier.length > 128 || tiers.size >= MAX_SERVICE_TIERS && !tiers.has(tier)) {
        throw new Error("Too many tariff options");
      }
      tiers.add(tier);
    }
  };
  const before = mirrorStamp();
  for (const product of products) {
    for (const read of mirrorSchedules) observeSchedule(read(provider, product)?.rates);
  }
  const mirrors = new Map([...products].map(product => [product, new Map([...tiers].map(serviceTier =>
    [serviceTier, resolveTariff(provider, product, null, { serviceTier })]))]));
  // Another process can replace a mirror while its service tiers are read.
  if (mirrorStamp() !== before) mirrors.clear();

  return db.transaction(() => {
    const tariffProofRevision = Number(db.get("SELECT value FROM _meta WHERE key = ?", [TARIFF_PROOF_REVISION])?.value ?? 0);
    const sourceTimes = new Map(db.all("SELECT source, lastChangedAt FROM tariffSourceState").map(
      ({ source, lastChangedAt }) => [source, lastChangedAt > at ? lastChangedAt : at]));
    const overrides = pricingKv.read(db, provider);
    const custom = new Map();
    const historical = new Map();
    for (const product of products) {
      const schedule = readCustomSchedule(db, provider, product, overrides);
      custom.set(product, schedule);
      observeSchedule(schedule?.rates);
      historical.set(product, readHistoricalTariffs(db, provider, product,
        { at, sourceTimes, observeSchedule }, findActiveTariffAtSync));
    }

    const choices = new Map();
    for (const serviceTier of tiers) {
      const options = { serviceTier };
      const tariff = selectUsageTariff(model, routedModel, product => {
        const schedule = custom.get(product);
        if (!schedule) return null;
        const selected = resolveUsageTariff(provider, product, { [product]: schedule.rates }, null, options);
        return selected.rates ? { ...selected, pricing: {
          ...selected.pricing, version: schedule.version, validFrom: schedule.validFrom,
        } } : null;
      }, product => historical.get(product)?.(serviceTier) ??
        getMirrorTariffAt(db, mirrors.get(product)?.get(serviceTier), instant, true));
      if (!tariff) continue;
      const { serviceTiers: _unused, ...rates } = tariff.rates;
      if ((rates.tiers?.length ?? 0) > MAX_CONTEXT_TIERS) throw new Error("Too many context tiers");
      choices.set(serviceTier, { rates, pricing: tariff.pricing });
    }
    return { tariffProofRevision, select: serviceTier => choices.get(serviceTier || null) ?? unpriced };
  });
}

function recordCustomChange(db, provider, model, at, rates, previous) {
  const history = readCustomPricingHistory(db, provider, model);
  const changes = customPricingTimeline(history, previous).filter(change => change.at === null || change.at < at);
  changes.push({ at, rates });
  pricingHistory.write(db, customPricingHistoryKey(provider, model), changes);
}

function writeCustomChange(db, provider, model, at, rates, previous) {
  if (customRatesEqual(rates, previous)) return previous;
  const updated = rates === null ? null : { ...rates, updatedAt: at };
  recordCustomChange(db, provider, model, at, updated, previous);
  const key = customPricingHistoryKey(provider, model);
  if (updated) pricingRevision.write(db, key, { version: randomUUID(), digest: rateDigest(updated) });
  else db.run("DELETE FROM kv WHERE scope = 'pricingRevision' AND key = ?", [key]);
  return updated;
}

/** Replace the current overrides inside the caller's configuration transaction. */
export function replacePricing(db, incoming) {
  const at = new Date().toISOString();
  const stored = new Map(db.all("SELECT key, value FROM kv WHERE scope = 'pricing'")
    .map(({ key, value }) => [key, parseJson(value)]));
  for (const provider of new Set([...stored.keys(), ...Object.keys(incoming)])) {
    const current = stored.get(provider);
    const models = Object.hasOwn(incoming, provider) ? incoming[provider] : null;
    const entries = [];
    for (const model of new Set([...Object.keys(current ?? {}), ...Object.keys(models ?? {})])) {
      const rates = writeCustomChange(db, provider, model, at, currentCustomRates(models, model), currentCustomRates(current, model));
      if (rates !== null) entries.push([model, rates]);
    }
    if (entries.length) pricingKv.write(db, provider, Object.fromEntries(entries));
    else db.run("DELETE FROM kv WHERE scope = 'pricing' AND key = ?", [provider]);
  }
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    const at = new Date().toISOString();
    for (const [provider, models] of Object.entries(pricingData)) {
      const current = pricingKv.read(db, provider) ?? {};
      const updated = Object.entries(models).map(([model, rates]) =>
        [model, writeCustomChange(db, provider, model, at, rates, currentCustomRates(current, model))]);
      pricingKv.write(db, provider, { ...current, ...Object.fromEntries(updated) });
    }
  });
  invalidatePricingCache();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    const current = pricingKv.read(db, provider) ?? {};
    const at = new Date().toISOString();
    for (const id of model ? [model] : Object.keys(current)) {
      if (!Object.hasOwn(current, id)) continue;
      writeCustomChange(db, provider, id, at, null, currentCustomRates(current, id));
      delete current[id];
    }
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      pricingKv.write(db, provider, current);
    }
  });
  invalidatePricingCache();
  return await getUserPricing();
}

export async function resetAllPricing() {
  const db = await getAdapter();
  db.transaction(() => replacePricing(db, {}));
  invalidatePricingCache();
  return {};
}

/**
 * Every provider + model that carried traffic in the last `days`, with the tariff
 * a new request would be billed at right now. Feeds Settings → Pricing.
 */
export async function getPricingOverview(days = 30) {
  const db = await getAdapter();
  const since = new Date(Date.now() - (days - 1) * 86400000);
  const sinceKey = `${since.getFullYear()}-${String(since.getMonth() + 1).padStart(2, "0")}-${String(since.getDate()).padStart(2, "0")}`;
  const rows = db.all(`SELECT data FROM usageDaily WHERE dateKey >= ?`, [sinceKey]);

  const used = new Map();
  for (const row of rows) {
    const day = parseJson(row.data, {}) || {};
    for (const [key, m] of Object.entries(day.byModel || {})) {
      const model = m.rawModel || key.split("|")[0];
      const provider = m.provider || key.split("|")[1] || "";
      if (!model || !provider) continue;
      const id = `${provider}\u0000${model}`;
      const acc = used.get(id) || { provider, model, requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
      acc.requests += m.requests || 0;
      acc.promptTokens += m.promptTokens || 0;
      acc.completionTokens += m.completionTokens || 0;
      acc.cost += m.cost || 0;
      used.set(id, acc);
    }
  }

  // Overrides for models with no recent traffic still belong on the page.
  const user = await getUserPricing();
  for (const [provider, models] of Object.entries(user)) {
    for (const model of Object.keys(models)) {
      const id = `${provider}\u0000${model}`;
      if (!used.has(id)) used.set(id, { provider, model, requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 });
    }
  }

  const models = [];
  for (const entry of used.values()) {
    const tariff = await getUsageTariff(entry.provider, entry.model);
    models.push({ ...entry, rates: tariff.rates, pricing: tariff.pricing });
  }
  models.sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model));
  return { days, models };
}
