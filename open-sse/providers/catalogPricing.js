// models.dev normalization and provider-scoped lookup. Safe to import without node:fs.
import { PRICING_VERSION, hasBaseRates, hasTokenUnit, isContextThreshold, isRecord, own, rateFields, selectServiceRates, sortContextTiers, validateRateSchedule } from "./pricingRates.js";

// proxyroute provider id -> models.dev provider id.
export const PRICING_PROVIDER_ALIASES = {
  github: "github-copilot",
  gh: "github-copilot",
  ag: "antigravity",
  cx: "codex",
  cc: "anthropic",
  gc: "google",
  glm: "zai",
  "glm-cn": "zhipuai",
  claude: "anthropic",
  gemini: "google",
  kimi: "moonshotai",
  "kimi-cn": "moonshotai-cn",
  qwen: "alibaba",
  "qwen-cn": "alibaba-cn",
  zhipu: "zhipuai",
  hunyuan: "tencent",
  doubao: "volcengine",
  mistralai: "mistral",
  muse: "meta",
  "cloudflare-ai": "cloudflare-workers-ai",
};

// Flat-fee / OAuth providers: priced at the model vendor's list price.
export const SUBSCRIPTION_PROVIDERS = new Set([
  "codex", "cx", "claude", "cc", "github", "gh", "gitlab", "cursor", "kiro", "antigravity", "ag", "gemini-cli", "gc",
  "qoder", "qoder-cn", "windsurf", "trae", "zed", "cline", "clinepass", "kilocode",
  "devin-cli", "grok-cli", "iflow", "codebuddy-cn", "codebuddy-intl", "alicode",
  "alicode-intl", "minimax-code", "minimax-code-global", "xiaomi-tokenplan",
  "chatgpt-web", "gemini-web", "grok-web", "perplexity-web", "deepseek-web", "muse-web", "uc-web",
]);

// models.dev providers holding first-party list prices, chosen by model id prefix.
const VENDOR_RULES = [
  [/^(gpt-|o[1-9](-|$)|chatgpt-|codex-|computer-use|text-embedding-|gpt-image|dall-e|whisper|tts-)/, "openai"],
  [/^claude-/, "anthropic"],
  [/^(gemini-|gemma-|imagen-|veo-)/, "google"],
  [/^grok-/, "xai"],
  [/^deepseek-/, "deepseek"],
  [/^glm-/, "zai"],
  [/^(kimi-|moonshot-)/, "moonshotai"],
  [/^(qwen|qwq-)/, "alibaba"],
  [/^(mistral-|codestral-|devstral-|magistral-|ministral-|pixtral-|open-mistral)/, "mistral"],
  [/^(minimax-|abab)/, "minimax"],
  [/^muse-/, "meta"],
];
export const VENDOR_PROVIDERS = [...new Set(VENDOR_RULES.map(([, id]) => id))];

const MANUFACTURERS = new Set([
  ...VENDOR_PROVIDERS, "alibaba-cn", "zhipuai", "moonshotai-cn", "minimax-cn", "tencent", "volcengine",
  "cohere", "nvidia", "xiaomi",
]);

const VENDOR_NAMESPACES = {
  gemini: "google", "x-ai": "xai", "z-ai": "zai", qwen: "alibaba", mistralai: "mistral",
};

const COST_FIELDS = {
  input: "input", output: "output", cached: "cache_read",
  cache_creation: "cache_write", cache_creation_1h: "cache_write_1h", reasoning: "reasoning",
};

export function isModelId(id) {
  return typeof id === "string" && id.length > 0 && !/[\s\x00-\x1f\x7f]/u.test(id) &&
    id.split("/").every(part => part && part !== "." && part !== "..");
}

// A provider prefix is only removable when its identity is verified by the
// provider table. Product suffixes, punctuation and case are part of the ID.
function qualifiedVendor(model) {
  const slash = model.indexOf("/");
  if (slash < 0) return null;
  const name = model.slice(0, slash);
  return own(VENDOR_NAMESPACES, name) || name;
}

export function vendorForModel(model) {
  if (!isModelId(model)) return null;
  const explicit = qualifiedVendor(model);
  if (explicit) return MANUFACTURERS.has(explicit) ? explicit : null;
  return VENDOR_RULES.find(([rule]) => rule.test(model.toLowerCase()))?.[1] ?? null;
}

export function pricingTarget(provider, model) {
  if (!isModelId(provider) || provider.includes("/") || !isModelId(model)) return null;
  const upstream = own(PRICING_PROVIDER_ALIASES, provider) || provider;
  if (SUBSCRIPTION_PROVIDERS.has(provider)) {
    const vendor = vendorForModel(model);
    return vendor ? { provider: vendor, kind: "vendor", requestProvider: provider } : null;
  }
  return { provider: upstream, kind: MANUFACTURERS.has(upstream) ? "vendor" : "gateway" };
}

// models.dev publishes USD per million tokens. The explicit threshold array
// supersedes the legacy context_over_200k field when both are present.
export function toRates(cost) {
  const rates = toRateSchedule(cost);
  if (!rates) return null;
  if (isRecord(cost.service_tiers)) {
    const serviceTiers = Object.fromEntries(Object.entries(cost.service_tiers)
      .map(([tier, schedule]) => [tier, toRateSchedule(schedule)])
      .filter(([, schedule]) => schedule));
    if (Object.keys(serviceTiers).length) rates.serviceTiers = serviceTiers;
  }
  return rates;
}

function toRateSchedule(cost) {
  if (!hasTokenUnit(cost, "usd_per_million_tokens")) return null;
  const rates = rateFields(cost, COST_FIELDS);
  if (!hasBaseRates(rates)) return null;
  const tiers = [];
  const rows = cost.tiers ?? (isRecord(cost.context_over_200k)
    ? [{ ...cost.context_over_200k, tier: { type: "context", size: 200_000 } }]
    : []);
  if (!Array.isArray(rows)) return null;
  for (const row of rows) {
    const threshold = row?.tier?.size;
    if (row?.tier?.type !== "context" || !isContextThreshold(threshold) ||
        !hasTokenUnit(row, "usd_per_million_tokens")) continue;
    const parsed = rateFields(row, COST_FIELDS);
    if (hasBaseRates(parsed)) tiers.push({ above: threshold, ...parsed });
  }
  const sorted = sortContextTiers(tiers);
  if (!sorted) return null;
  if (sorted.length) rates.tiers = sorted;
  return rates;
}

export function buildPricing(catalog, localIds = []) {
  const keep = new Set(VENDOR_PROVIDERS);
  for (const id of localIds) keep.add(own(PRICING_PROVIDER_ALIASES, id) || id);

  const providers = Object.create(null);
  for (const upstream of keep) {
    const provider = own(catalog, upstream);
    if (provider?.id !== undefined && provider.id !== upstream) continue;
    const models = provider?.models;
    if (!isRecord(models)) continue;
    const rows = Object.entries(models).flatMap(([id, model]) => {
      if (!isModelId(id) || (model?.id !== undefined && model.id !== id)) return [];
      const rates = toRates(model?.cost);
      return rates ? [[id, rates]] : [];
    });
    if (rows.length) providers[upstream] = Object.fromEntries(rows);
  }
  return { providers };
}

// Check exact IDs first. A bare gateway ID may refer to a qualified ID only
// when precisely one full identity in the gateway table has that same leaf.
export function catalogModelIds(table, target, model, exactOnly = false) {
  const rows = own(table?.providers, target.provider);
  if (!isRecord(rows)) return [];
  // The selected provider may sell another publisher's product under its full ID.
  // Namespace checks only govern fallback to a different spelling.
  if (own(rows, model) !== undefined) return [model];
  if (target.kind === "vendor") {
    const namespace = qualifiedVendor(model);
    if (namespace && namespace !== target.provider) return [];
    if (namespace) {
      const bare = model.slice(model.indexOf("/") + 1);
      return own(rows, bare) !== undefined ? [bare] : [];
    }
    if (exactOnly) return [];
    return Object.keys(rows).filter(id => qualifiedVendor(id) === target.provider &&
      id.slice(id.indexOf("/") + 1) === model);
  }
  if (exactOnly || model.includes("/")) return [];
  return Object.keys(rows).filter(id => id.endsWith("/" + model));
}

// Even an explicit source alias must stay within its publisher and billing variant.
export function compatibleAlias(alias, target) {
  const namespace = id => id.slice(0, id.lastIndexOf("/") + 1);
  const variant = id => id.match(/:[^/]+$|-(?:pro|fast|flex|\d{8}|\d{4}-\d{2}-\d{2})$/i)?.[0];
  return isModelId(alias) && isModelId(target) && namespace(alias) === namespace(target) &&
    variant(alias) === variant(target);
}

export function catalogRateHit(table, target, id, options) {
  if (!isModelId(id)) return null;
  const rows = own(table?.providers, target.provider);
  const requested = own(rows, id);
  const model = requested?.aliasOf ?? id;
  if (model !== id && !compatibleAlias(id, model)) return null;
  const raw = own(rows, model);
  if (raw?.aliasOf !== undefined || !hasTokenUnit(raw, "usd_per_million_tokens")) return null;
  const selected = selectServiceRates(raw, options?.serviceTier, target.requestProvider ?? target.provider);
  const rates = validateRateSchedule(selected);
  if (!rates) return null;
  if (selected === raw && isRecord(raw.serviceTiers)) {
    const serviceTiers = Object.fromEntries(Object.entries(raw.serviceTiers)
      .map(([tier, schedule]) => [tier, validateRateSchedule(schedule)])
      .filter(([, schedule]) => schedule));
    if (Object.keys(serviceTiers).length) rates.serviceTiers = serviceTiers;
  }
  return {
    provider: target.provider, kind: target.kind, model, rates,
    ...(options?.serviceTier ? { serviceTier: options.serviceTier } : {}),
    ...Object.fromEntries([
      ["version", selected.version ?? raw.version],
      ["validFrom", selected.validFrom ?? raw.validFrom ?? raw.effectiveFrom],
      ["validTo", selected.validTo ?? raw.validTo ?? raw.effectiveTo],
    ].filter(([, value]) => typeof value === "string" && value.length)),
  };
}

export function lookupCatalogPricing(table, provider, model, options) {
  const target = pricingTarget(provider, model);
  if (!target || (table?.v !== undefined && table.v !== PRICING_VERSION)) return null;
  const ids = catalogModelIds(table, target, model);
  return ids.length === 1 ? catalogRateHit(table, target, ids[0], options) : null;
}
