import { getAdapter } from "@/lib/db/driver.js";
import { getPricingOverview, getPricingTariffs } from "@/lib/db/repos/pricingRepo.js";
import { getPendingUsageEstimate, getPendingUsageModels } from "@/lib/db/repos/usageRepo.js";
import { getPricingCatalogInfo } from "open-sse/providers/catalogPricingFile.js";
import { getSyncState } from "@/lib/modelCatalog/sync.js";
import { pricingCatalog } from "../catalogStatus.js";
import {
  adminOnly, amount, count, json, modelId, pageParam, providerId, publicTariff, serviceTierId, timestamp,
  usageVariantIdentity, validQuery,
} from "../management.js";

export const dynamic = "force-dynamic";

const DAYS = 30;
const MAX_PAGE = 250;
const DEFAULT_PAGE = 100;
const queryNames = ["limit", "offset", "provider", "model", "serviceTier", "estimateLimit", "estimateOffset"];

function queryOptions(params) {
  if (!validQuery(params, queryNames)) return null;
  const limit = pageParam(params, "limit", DEFAULT_PAGE, 1, MAX_PAGE);
  const offset = pageParam(params, "offset", 0, 0, Number.MAX_SAFE_INTEGER);
  if (limit === null || offset === null) return null;
  if (queryNames.slice(2).every(key => !params.has(key))) return { limit, offset, selected: null };

  const provider = providerId(params.get("provider"));
  const model = modelId(params.get("model"));
  const serviceTier = serviceTierId(params.get("serviceTier"));
  const estimateLimit = pageParam(params, "estimateLimit", DEFAULT_PAGE, 1, MAX_PAGE);
  const estimateOffset = pageParam(params, "estimateOffset", 0, 0, Number.MAX_SAFE_INTEGER);
  if (!provider || !model || (params.has("serviceTier") && !serviceTier) ||
      estimateLimit === null || estimateOffset === null) return null;
  return { limit, offset, selected: { provider, model, serviceTier, limit: estimateLimit, offset: estimateOffset } };
}

const modelKey = (provider, model) => JSON.stringify([provider, model]);

// Only compact spaces around a final thinking suffix. modelId still validates
// the whole product, including the suffix, before it becomes a summary key.
function requestModelId(value) {
  if (typeof value !== "string" || value.length > 200) return null;
  return modelId(value.replace(/ *(\([a-z\d]+\)) *$/i, "$1"));
}

function summaryRows(models) {
  const grouped = new Map();
  for (const row of models) {
    const provider = providerId(row.provider);
    const model = row.requests ? requestModelId(row.model) : modelId(row.model);
    if (!provider || !model) continue;
    const key = modelKey(provider, model);
    const total = grouped.get(key) ?? { provider, model, requests: 0, promptTokens: 0, completionTokens: 0, cost: 0 };
    total.requests += row.requests;
    total.promptTokens += row.promptTokens;
    total.completionTokens += row.completionTokens;
    total.cost += row.cost;
    grouped.set(key, total);
  }
  return [...grouped.values()].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model));
}

// Keep the request identity used by the summary and group by pricing product,
// routed product, response model and service tier within each request identity.
async function recentUsageVariants(days) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - (days - 1));
  cutoff.setHours(0, 0, 0, 0);
  const db = await getAdapter();
  const rows = db.all(`
    SELECT provider, model,
      CASE WHEN json_valid(meta) THEN json_type(meta, '$.pricingModel') IS NOT NULL ELSE 0 END AS hasPricingModel,
      CASE WHEN json_valid(meta) THEN json_extract(meta, '$.pricingModel') END AS pricingModel,
      CASE WHEN json_valid(meta) THEN json_extract(meta, '$.resolvedModel') END AS resolvedModel,
      CASE WHEN json_valid(meta) THEN json_extract(meta, '$.serviceTier') END AS serviceTier,
      CASE WHEN json_valid(meta) THEN
        CASE WHEN json_type(meta, '$.pricingModel') IS NOT NULL AND json_type(meta, '$.routedModel') = 'text'
          THEN json_extract(meta, '$.routedModel') END
      END AS routedModel,
      count(*) AS requests,
      sum(CASE WHEN cost > 0 OR
        (CASE WHEN json_valid(meta) THEN json_extract(meta, '$.costStatus') END) IN ('priced', 'free', 'zero')
        THEN 1 ELSE 0 END) AS pricedRequests
    FROM usageHistory
    WHERE timestamp >= ? AND provider IS NOT NULL AND model IS NOT NULL
    GROUP BY provider, model, hasPricingModel, pricingModel, resolvedModel, serviceTier, routedModel
    ORDER BY requests DESC, pricingModel, resolvedModel, serviceTier, routedModel
  `, [cutoff.toISOString()]);
  const byModel = new Map();
  for (const row of rows) {
    const model = requestModelId(row.model);
    if (!model) continue;
    const key = modelKey(row.provider, model);
    if (!byModel.has(key)) byModel.set(key, new Map());
    const variants = byModel.get(key);
    const identity = usageVariantIdentity(row);
    // Several unsafe stored values can reduce to the same public identity.
    const variantKey = JSON.stringify(Object.values(identity));
    const variant = variants.get(variantKey) ?? { ...identity, requests: 0, pricedRequests: 0 };
    variant.requests += row.requests;
    variant.pricedRequests += row.pricedRequests;
    variants.set(variantKey, variant);
  }
  return byModel;
}

async function overviewModels(models, variants) {
  const tariffs = new Map();
  async function getTariffs(provider, model, serviceTier = null, routedModel = null) {
    const key = JSON.stringify([provider, model, serviceTier, routedModel]);
    if (!tariffs.has(key)) {
      tariffs.set(key, getPricingTariffs(provider, model, { serviceTier, routedModel }).then(({ applied, underlying }) => ({
        applied: publicTariff(applied, provider),
        underlying: publicTariff(underlying, provider),
      })));
    }
    return tariffs.get(key);
  }

  // Keep lookups sequential. A large catalog should not start unbounded repository work.
  const output = [];
  for (const row of summaryRows(models)) {
    const { provider, model } = row;
    const currentDefault = await getTariffs(provider, model);
    const usageVariants = [];
    const usedVariants = variants.get(modelKey(provider, model));
    let rawRequests = 0;
    let pricedRequests = 0;
    for (const { requests, pricedRequests: priced, ...identity } of usedVariants?.values() ?? []) {
      rawRequests += requests;
      pricedRequests += priced;
      const { pricingModel, routedModel, serviceTier, invalidServiceTier } = identity;
      const tariff = pricingModel && !invalidServiceTier
        ? await getTariffs(provider, pricingModel, serviceTier, routedModel) : { applied: null, underlying: null };
      usageVariants.push({
        ...identity, requests: count(requests),
        tariffBasis: "current-tariff", ...tariff,
      });
    }
    const hasKnownCost = row.cost > 0 || row.requests === 0 || pricedRequests > 0;
    // Daily totals can outlive the raw requests that establish cost coverage.
    const costPartial = rawRequests !== row.requests || (hasKnownCost && pricedRequests < rawRequests);
    output.push({
      provider, model,
      requests: count(row.requests),
      promptTokens: count(row.promptTokens),
      completionTokens: count(row.completionTokens),
      cost: hasKnownCost ? amount(row.cost) : null,
      costPartial,
      rates: currentDefault.applied.rates,
      pricing: currentDefault.applied.pricing,
      currentDefault,
      usageVariants,
    });
  }
  return output;
}

function pendingPage(page, { limit, offset }) {
  return {
    scope: "all-retained-history", limit, offset,
    totalModels: count(page.totalModels),
    totalGroups: count(page.totalGroups),
    totalRequests: count(page.totalRequests),
    models: page.models.flatMap(row => {
      const provider = providerId(row.provider);
      const model = modelId(row.model);
      const serviceTier = serviceTierId(row.serviceTier);
      return provider && model && (row.serviceTier === null || serviceTier) ? [{
        provider, model, serviceTier,
        pendingRequests: count(row.pendingRequests),
        firstUsageAt: timestamp(row.firstUsageAt),
        lastUsageAt: timestamp(row.lastUsageAt),
      }] : [];
    }),
  };
}

async function selectedEstimate(selected) {
  if (!selected) return null;
  const { provider, model, serviceTier, limit, offset } = selected;
  const result = await getPendingUsageEstimate(provider, model, { serviceTier, limit, offset });
  return {
    provider, model, serviceTier, limit, offset,
    basis: "current-tariff",
    estimatedAt: timestamp(result.estimatedAt),
    estimatedCost: result.estimatedRequests > 0 ? amount(result.estimatedCost) : null,
    estimatedRequests: count(result.estimatedRequests),
    scannedRequests: count(result.scannedRequests),
    hasMore: result.hasMore === true,
  };
}

export const GET = adminOnly(async (request) => {
  const options = queryOptions(new URL(request.url).searchParams);
  if (!options) return json({ error: "Invalid pricing overview query" }, 400);

  const { limit, offset, selected } = options;
  const [{ days, models }, variants, pending, estimate] = await Promise.all([
    getPricingOverview(DAYS),
    recentUsageVariants(DAYS),
    getPendingUsageModels({ limit, offset }),
    selectedEstimate(selected),
  ]);

  return json({
    days,
    models: await overviewModels(models, variants),
    catalog: pricingCatalog(getPricingCatalogInfo(), getSyncState()),
    pending: pendingPage(pending, options),
    estimate,
  });
}, "Could not load pricing overview");
