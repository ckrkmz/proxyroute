import { isModelId, SUBSCRIPTION_PROVIDERS } from "./catalogPricing.js";
import { hasBaseRates, hasTokenUnit, own, selectServiceRates, validateRateSchedule } from "./pricingRates.js";

const unpriced = { rates: null, pricing: { source: "default", matched: false } };

function userTariff(provider, model, userModels, options) {
  const override = own(userModels, model);
  if (!hasTokenUnit(override, "usd_per_million_tokens")) return null;
  const selected = selectServiceRates(override, options?.serviceTier, provider);
  const rates = validateRateSchedule(selected);
  if (!rates) return null;
  const timestamp = selected.updatedAt ?? override.updatedAt;
  return {
    rates,
    pricing: {
      source: "user", kind: "custom", matched: true, ref: `${provider}/${model}`,
      version: timestamp ?? "legacy", validFrom: timestamp ?? null, validTo: null,
      ...(timestamp ? { updatedAt: timestamp } : {}),
      ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}),
    },
  };
}

export function resolveUsageTariff(provider, model, userModels, catalogHit, options) {
  if (!isModelId(provider) || provider.includes("/") || !isModelId(model)) return unpriced;
  const custom = userTariff(provider, model, userModels, options);
  if (custom) return custom;
  if (!hasBaseRates(catalogHit?.rates)) return unpriced;
  const { source, version, syncedAt, validFrom, validTo, kind } = catalogHit;
  const serviceTier = options?.serviceTier ?? catalogHit.serviceTier;
  if (catalogHit.serviceTier && catalogHit.serviceTier !== serviceTier) return unpriced;
  const rates = catalogHit.serviceTier ? catalogHit.rates : selectServiceRates(catalogHit.rates, serviceTier, provider);
  if (!rates) return unpriced;
  return {
    rates,
    pricing: {
      source, kind, matched: true, ref: `${catalogHit.provider}/${catalogHit.model}`,
      version: version ?? syncedAt ?? null, syncedAt: syncedAt ?? null,
      validFrom: validFrom ?? null, validTo: validTo ?? null,
      ...(SUBSCRIPTION_PROVIDERS.has(provider) ? { apiEquivalent: true } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    },
  };
}

// A complete exact override can be resolved without touching either file.
export function createUsageTariffResolver(lookupCatalog) {
  return (provider, model, userModels, options) => {
    if (!isModelId(provider) || provider.includes("/") || !isModelId(model)) return unpriced;
    const custom = userTariff(provider, model, userModels, options);
    if (custom) return custom;
    const hit = lookupCatalog(provider, model, options);
    // The lookup contract returns an already selected schedule. Older readers
    // omit the tier marker, so carry the option through without selecting twice.
    const selected = hit && options?.serviceTier && !hit.serviceTier
      ? { ...hit, serviceTier: options.serviceTier } : hit;
    return resolveUsageTariff(provider, model, null, selected, options);
  };
}
