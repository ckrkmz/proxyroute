import { getPricingForModel } from "./pricing.js";

// Version is the revision date of the bundled table, not the request date.
const builtIn = { source: "default", version: "2026-11-23" };
const unpriced = { source: "default", version: builtIn.version, matched: false };

const hasOverride = (models, model) => models && Object.hasOwn(models, model);

// Resolve rates and provenance from the provider's stored overrides, a catalog
// match (if any), and the built-in table.
export function resolveUsageTariff(provider, model, userModels, catalogHit) {
  if (!provider || !model) return { rates: null, pricing: unpriced };
  if (hasOverride(userModels, model)) {
    const { updatedAt, ...rates } = userModels[model];
    return { rates, pricing: updatedAt ? { source: "user", updatedAt } : { source: "user", version: "legacy" } };
  }

  const hit = catalogHit;
  if (hit) {
    return {
      rates: hit.rates,
      pricing: {
        source: hit.source,
        version: hit.syncedAt ? String(hit.syncedAt).slice(0, 10) : null,
        ref: `${hit.provider}/${hit.model}`,
        kind: hit.kind,
      },
    };
  }

  const rates = getPricingForModel(provider, model);
  if (!rates) return { rates: null, pricing: unpriced };
  // The built-in reasoning column is an estimate. Thinking bills at the output rate.
  const { reasoning: _reasoning, ...rest } = rates;
  return { rates: rest, pricing: builtIn };
}

// User overrides do not require accessing the catalog file.
export function createUsageTariffResolver(lookupCatalog) {
  return (provider, model, userModels) => resolveUsageTariff(
    provider, model, userModels,
    provider && model && !hasOverride(userModels, model) ? lookupCatalog(provider, model) : null,
  );
}
