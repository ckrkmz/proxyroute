import { compatibleAlias, isModelId } from "./catalogPricing.js";
import {
  TOKENS_PER_MILLION, hasBaseRates, hasTokenUnit, isContextThreshold, isRate, isRecord, own, sortContextTiers,
} from "./pricingRates.js";

// Map source names only when they identify the same provider and billing surface.
const PROVIDERS = {
  gemini: "google",
  moonshot: "moonshotai",
  dashscope: "alibaba",
  bigmodel: "zhipuai",
  xiaomi_mimo: "xiaomi",
  "text-completion-openai": "openai",
  together_ai: "together",
  fireworks_ai: "fireworks",
  opencode: "opencode-zen",
  opencode_go: "opencode-go",
  github_copilot: "github-copilot",
  vercel_ai_gateway: "vercel-ai-gateway",
  vertex_ai: "vertex",
};

const TEXT_MODES = new Set(["chat", "completion", "responses", "embedding"]);
const FIELDS = {
  input_cost_per_token: "input",
  output_cost_per_token: "output",
  cache_read_input_token_cost: "cached",
  input_cost_per_token_cache_hit: "cached",
  cache_creation_input_token_cost: "cache_creation",
  cache_creation_input_token_cost_above_1hr: "cache_creation_1h",
  output_cost_per_reasoning_token: "reasoning",
};

const COST_KEY = new RegExp(
  `^(${Object.keys(FIELDS).sort((a, b) => b.length - a.length).join("|")})` +
  "(_above_([1-9][0-9]*)(k?)_tokens)?(_(flex|priority|ultrafast|fast|balanced|batches|decisions))?$",
);

function parseRates(row) {
  if (!hasTokenUnit(row, "usd_per_token") || (row.mode !== undefined && !TEXT_MODES.has(row.mode))) return null;
  const schedules = new Map([["", new Map([[0, {}]])]]);
  const invalid = new Set();
  for (const [key, value] of Object.entries(row)) {
    const match = COST_KEY.exec(key);
    if (!match) continue;
    const [, name, context, count, unit, , service = ""] = match;
    const above = context ? Number(count) * (unit ? 1000 : 1) : 0;
    if (context && !isContextThreshold(above)) continue;
    if (!schedules.has(service)) schedules.set(service, new Map());
    const tiers = schedules.get(service);
    if (!tiers.has(above)) tiers.set(above, {});
    const rates = tiers.get(above);
    const field = FIELDS[name];
    // Prefer the canonical cache read field when both source fields exist.
    if (name === "input_cost_per_token_cache_hit" && Object.hasOwn(row, key.replace(name, "cache_read_input_token_cost"))) continue;
    const rate = isRate(value) ? value * TOKENS_PER_MILLION : undefined;
    if (isRate(rate)) {
      if (Object.hasOwn(rates, field) && rates[field] !== rate) invalid.add(rates);
      rates[field] = rate;
    } else if (field === "input" || field === "output") invalid.add(rates);
  }

  function schedule(tiers) {
    const base = tiers.get(0);
    if (!hasBaseRates(base) || invalid.has(base)) return null;
    const contextTiers = [...tiers]
      .filter(([above, rates]) => above > 0 && !invalid.has(rates) && Object.keys(rates).length)
      .map(([above, rates]) => ({ above, ...rates }));
    if (contextTiers.length) base.tiers = sortContextTiers(contextTiers);
    return base;
  }

  const base = schedule(schedules.get(""));
  if (!base) return null;
  schedules.delete("");
  const serviceTiers = Object.fromEntries([...schedules]
    .map(([name, tiers]) => [name, schedule(tiers)])
    .filter(([, rates]) => rates));
  if (Object.keys(serviceTiers).length) base.serviceTiers = serviceTiers;
  return base;
}

function identity(key, sourceProvider) {
  if (!isModelId(key) || !isModelId(sourceProvider) || !/^[a-z][a-z0-9_-]*$/.test(sourceProvider)) return null;
  const prefix = sourceProvider + "/";
  const provider = own(PROVIDERS, sourceProvider) || sourceProvider;
  const id = key.startsWith(prefix) ? key.slice(prefix.length) : key;
  // LiteLLM uses openrouter/<vendor>/<model> for explicitly metered router rows.
  if (provider === "openrouter" && (!key.startsWith(prefix) || !id.includes("/"))) return null;
  return isModelId(id) ? { provider, id, prefix } : null;
}

function equivalent(left, right) {
  if (!isRecord(left) || !isRecord(right)) return left === right;
  return Object.keys(left).length === Object.keys(right).length && Object.keys(left)
    .every(key => Array.isArray(left[key]) && Array.isArray(right[key])
      ? left[key].length === right[key].length && left[key].every((item, index) => equivalent(item, right[key][index]))
      : equivalent(left[key], right[key]));
}

// LiteLLM's first path component is a transport prefix only when it agrees
// with litellm_provider. Retain the entire model ID behind that prefix.
export function buildLiteLLMPricing(raw) {
  const providers = Object.create(null);
  if (!isRecord(raw)) return { providers };

  const rows = new Map();
  const conflicts = new Set();
  for (const [key, entry] of Object.entries(raw)) {
    if (key === "sample_spec" || entry?.alias_of !== undefined) continue;
    const model = identity(key, entry?.litellm_provider);
    const rates = model && parseRates(entry);
    if (!rates) continue;
    rows.set(key, { ...model, rates });
    const table = providers[model.provider] ??= Object.create(null);
    const keyByProvider = `${model.provider}/${model.id}`;
    if (conflicts.has(keyByProvider)) continue;
    const previous = own(table, model.id);
    if (previous === undefined || equivalent(previous, rates)) {
      table[model.id] = rates;
    } else {
      conflicts.add(keyByProvider);
      delete table[model.id];
    }
  }

  for (const [key, entry] of Object.entries(raw)) {
    const target = rows.get(entry?.alias_of);
    if (!target || !key.startsWith(target.prefix) ||
        (entry.litellm_provider !== undefined && entry.litellm_provider + "/" !== target.prefix)) continue;
    const alias = key.slice(target.prefix.length);
    const table = providers[target.provider];
    const aliasKey = `${target.provider}/${alias}`;
    if (!isModelId(alias) || !table[target.id] || conflicts.has(aliasKey) ||
        !compatibleAlias(alias, target.id)) continue;
    const previous = own(table, alias);
    if (previous === undefined) {
      table[alias] = { ...table[target.id], aliasOf: target.id };
    } else if (previous.aliasOf !== undefined && previous.aliasOf !== target.id) {
      conflicts.add(aliasKey);
      delete table[alias];
    }
  }
  return { providers: Object.fromEntries(Object.entries(providers).filter(([, models]) => Object.keys(models).length)) };
}
