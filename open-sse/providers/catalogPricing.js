// Model prices from the models.dev catalog — build side (pure) and lookup side.
//
// models.dev publishes per-provider prices in USD per 1M tokens:
//   cost: { input, output, cache_read, cache_write, reasoning?,
//           tiers?: [{ input, output, cache_read, cache_write, tier: { type: "context", size } }] }
// The same first-party prices are mirrored by LiteLLM and OpenRouter (verified
// 2026-12-01 for the OpenAI / Anthropic / Google models proxyroute routes), so this
// is the source of truth for "what the model costs".
//
// Two ways a request is priced from the catalog:
//   1. Metered gateways (openrouter, deepseek, xai, groq …) — the gateway's own row,
//      including a deliberate $0 for free models.
//   2. Subscription / OAuth providers (codex, claude code, copilot, kiro …) do not
//      bill per token; their "estimated cost" is the model vendor's list price.
//      Any provider without its own row falls back to the vendor row too.
//
// This file must stay free of node:fs so it can be bundled anywhere; the server
// reader (catalogPricingFile.js) feeds it the parsed file.

// proxyroute provider id -> models.dev provider id.
export const PRICING_PROVIDER_ALIASES = {
  github: "github-copilot",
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
  "cloudflare-ai": "cloudflare-workers-ai",
};

// Flat-fee / OAuth providers: priced at the model vendor's list price.
export const SUBSCRIPTION_PROVIDERS = new Set([
  "codex", "claude", "github", "gitlab", "cursor", "kiro", "antigravity", "gemini-cli",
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
];
export const VENDOR_PROVIDERS = [...new Set(VENDOR_RULES.map(([, id]) => id))];

// Reasoning-effort / mode suffixes that do not change the per-token price.
// "-fast" and "-pro" are NOT here: they are separately priced products.
const EFFORT_SUFFIX = /-(thinking|xhigh|high|medium|low|minimal|none|max|auto)$/;
const DATE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

// "anthropic/claude-opus-4.6:free" -> "claude-opus-4.6"
export function baseModelId(model) {
  if (!model) return "";
  const id = String(model);
  const withoutVendor = id.includes("/") ? id.split("/").pop() : id;
  return withoutVendor.toLowerCase().split(":")[0].trim();
}

// Candidate ids to try in order, most specific first.
export function modelIdCandidates(model) {
  const out = [];
  const add = (x) => { if (x && !out.includes(x)) out.push(x); };
  const base = baseModelId(model);
  add(base);
  // claude-opus-4.6 -> claude-opus-4-6 (Anthropic ids use dashes; gateways use dots)
  add(base.replace(/(\d)\.(\d)/g, "$1-$2"));
  for (const id of [...out]) {
    let x = id;
    // strip stacked suffixes: "-thinking-high", then a date stamp
    for (let i = 0; i < 3 && EFFORT_SUFFIX.test(x); i++) x = x.replace(EFFORT_SUFFIX, "");
    add(x);
    add(x.replace(DATE_SUFFIX, ""));
  }
  return out;
}

export function vendorForModel(model) {
  const base = baseModelId(model);
  for (const [re, vendor] of VENDOR_RULES) if (re.test(base)) return vendor;
  return null;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : undefined);

// models.dev cost object -> the internal rate shape used by calculateCostFromTokens.
export function toRates(cost) {
  if (!cost || num(cost.input) === undefined || num(cost.output) === undefined) return null;
  const rates = { input: num(cost.input), output: num(cost.output) };
  if (num(cost.cache_read) !== undefined) rates.cached = num(cost.cache_read);
  if (num(cost.cache_write) !== undefined) rates.cache_creation = num(cost.cache_write);
  if (num(cost.reasoning) !== undefined) rates.reasoning = num(cost.reasoning);
  const tiers = (Array.isArray(cost.tiers) ? cost.tiers : [])
    .filter((t) => t?.tier?.type === "context" && num(t.tier.size) > 0 && num(t.input) !== undefined)
    .map((t) => {
      const tier = { above: num(t.tier.size), input: num(t.input), output: num(t.output) ?? rates.output };
      if (num(t.cache_read) !== undefined) tier.cached = num(t.cache_read);
      if (num(t.cache_write) !== undefined) tier.cache_creation = num(t.cache_write);
      return tier;
    })
    .sort((a, b) => a.above - b.above);
  if (tiers.length) rates.tiers = tiers;
  return rates;
}

/**
 * Build the trimmed pricing table written next to the database.
 * @param {object} catalog   models.dev api.json
 * @param {string[]} localIds proxyroute provider ids from the registry
 * @returns {{ providers: Record<string, Record<string, object>> }}
 */
export function buildPricing(catalog, localIds = []) {
  const keep = new Set(VENDOR_PROVIDERS);
  for (const id of localIds) {
    const upstream = PRICING_PROVIDER_ALIASES[id] || id;
    if (catalog?.[upstream]) keep.add(upstream);
  }
  const providers = {};
  for (const upstream of keep) {
    const models = catalog?.[upstream]?.models;
    if (!models) continue;
    const table = {};
    for (const [modelId, model] of Object.entries(models)) {
      const rates = toRates(model?.cost);
      if (!rates) continue;
      const id = baseModelId(modelId);
      // first wins: "vendor/x" and "x" can collapse to the same id on gateways
      if (!table[id]) table[id] = rates;
    }
    if (Object.keys(table).length) providers[upstream] = table;
  }
  return { providers };
}

function findIn(table, model) {
  if (!table) return null;
  for (const id of modelIdCandidates(model)) {
    if (table[id]) return { id, rates: table[id] };
  }
  return null;
}

/**
 * Resolve a request's price from a built pricing table.
 * @returns {{ rates: object, provider: string, model: string, kind: "gateway"|"vendor" } | null}
 */
export function lookupCatalogPricing(table, provider, model) {
  if (!table?.providers || !model) return null;
  if (provider && !SUBSCRIPTION_PROVIDERS.has(provider)) {
    const upstream = PRICING_PROVIDER_ALIASES[provider] || provider;
    const hit = findIn(table.providers[upstream], model);
    if (hit) return { rates: hit.rates, provider: upstream, model: hit.id, kind: "gateway" };
  }
  const vendor = vendorForModel(model);
  if (vendor) {
    const hit = findIn(table.providers[vendor], model);
    if (hit) return { rates: hit.rates, provider: vendor, model: hit.id, kind: "vendor" };
  }
  return null;
}
