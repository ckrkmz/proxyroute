// All internal rates are USD per million text tokens.
export const PRICING_VERSION = 2;
export const TOKENS_PER_MILLION = 1_000_000;
const RATE_FIELDS = ["input", "output", "cached", "cache_creation", "cache_creation_1h", "reasoning"];
export const RATE_NAMES = Object.fromEntries(RATE_FIELDS.map(field => [field, field]));

export const isRecord = value => value !== null && typeof value === "object" && !Array.isArray(value);
export const own = (record, key) => isRecord(record) && Object.hasOwn(record, key) ? record[key] : undefined;
export const isRate = value => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const hasBaseRates = rates => isRecord(rates) && isRate(rates.input) && isRate(rates.output);
export const hasTokenUnit = (row, unit) =>
  isRecord(row) && (row.unit === undefined || row.unit === unit) && (row.currency === undefined || row.currency === "USD");
export const isContextThreshold = value => Number.isSafeInteger(value) && value > 0;

export function rateFields(row, names) {
  const rates = {};
  for (const [field, key] of Object.entries(names)) {
    const value = own(row, key);
    if (isRate(value)) rates[field] = value;
  }
  return rates;
}

// Each threshold is one published rate schedule. Conflicting rows at the same
// threshold make the schedule unsafe to use.
export function sortContextTiers(tiers) {
  const sorted = tiers.sort((a, b) => a.above - b.above);
  return sorted.some((tier, index) => index > 0 && sorted[index - 1].above === tier.above) ? null : sorted;
}

export function selectServiceRates(rates, serviceTier, provider) {
  if (!hasBaseRates(rates)) return null;
  if (serviceTier == null || serviceTier === "default" || serviceTier === "standard") return rates;
  // A published schedule wins, even for a provider's standard traffic label.
  if (typeof serviceTier !== "string") return null;
  const selected = own(rates.serviceTiers, serviceTier);
  if (selected === undefined && (
    ((provider === "gemini" || provider === "google") && serviceTier === "ON_DEMAND") ||
    (provider === "groq" && serviceTier === "on_demand")
  )) return rates;
  return hasBaseRates(selected) ? selected : null;
}

export function validateRateSchedule(row) {
  if (!hasBaseRates(row) || !hasTokenUnit(row, "usd_per_million_tokens")) return null;
  const rates = rateFields(row, RATE_NAMES);
  if (row.tiers === undefined) return rates;
  if (!Array.isArray(row.tiers)) return null;
  const tiers = row.tiers.flatMap(tier => {
    if (!isContextThreshold(tier?.above) || !hasTokenUnit(tier, "usd_per_million_tokens") ||
        ["input", "output"].some(key => Object.hasOwn(tier, key) && !isRate(tier[key]))) return [];
    const parsed = rateFields(tier, RATE_NAMES);
    return Object.keys(parsed).length ? [{ above: tier.above, ...parsed }] : [];
  });
  const sorted = sortContextTiers(tiers);
  if (!sorted) return null;
  if (sorted.length) rates.tiers = sorted;
  return rates;
}
