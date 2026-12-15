import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { makeKv } from "../helpers/kvStore.js";
import { getCatalogPricing } from "open-sse/providers/catalogPricingFile.js";
import { createUsageTariffResolver } from "open-sse/providers/usageTariff.js";

const pricingKv = makeKv("pricing");
const resolveTariff = createUsageTariffResolver(getCatalogPricing);
const CACHE_TTL_MS = 5000;

let cache = { value: null, expiresAt: 0 };

function invalidate() {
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

export async function getUsageTariff(provider, model) {
  const models = provider && model ? await pricingKv.get(provider) : null;
  return resolveTariff(provider, model, models);
}

// Atomic merge inside transaction (per-provider read-modify-write)
export async function updatePricing(pricingData) {
  const db = await getAdapter();
  db.transaction(() => {
    for (const [provider, models] of Object.entries(pricingData)) {
      const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      const current = row ? (parseJson(row.value, {}) || {}) : {};
      const merged = { ...current };
      for (const [model, pricing] of Object.entries(models)) {
        merged[model] = { ...pricing, updatedAt: new Date().toISOString() };
      }
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(merged)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetPricing(provider, model) {
  if (!provider) return await getUserPricing();
  const db = await getAdapter();
  db.transaction(() => {
    if (!model) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
      return;
    }
    const row = db.get(`SELECT value FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    const current = row ? (parseJson(row.value, {}) || {}) : {};
    delete current[model];
    if (Object.keys(current).length === 0) {
      db.run(`DELETE FROM kv WHERE scope = 'pricing' AND key = ?`, [provider]);
    } else {
      db.run(
        `INSERT INTO kv(scope, key, value) VALUES('pricing', ?, ?) ON CONFLICT(scope, key) DO UPDATE SET value = excluded.value`,
        [provider, stringifyJson(current)]
      );
    }
  });
  invalidate();
  return await getUserPricing();
}

export async function resetAllPricing() {
  await pricingKv.clear();
  invalidate();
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
