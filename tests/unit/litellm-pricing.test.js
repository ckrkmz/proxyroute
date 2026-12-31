import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildLiteLLMPricing } from "../../open-sse/providers/litellmPricing.js";
import { buildPricing, lookupCatalogPricing, toRates } from "../../open-sse/providers/catalogPricing.js";
import { createCatalogPricingReader, PRICING_VERSION } from "../../open-sse/providers/catalogPricingReader.js";
import { calculateCostFromTokens, ratesForPrompt } from "../../open-sse/providers/pricing.js";
import { createUsageTariffResolver } from "../../open-sse/providers/usageTariff.js";

const rate = (provider, input, output, fields = {}) => ({
  litellm_provider: provider, mode: "chat", input_cost_per_token: input / 1e6,
  output_cost_per_token: output / 1e6, ...fields,
});
const id = "openai/gpt-99-pricing";
const bare = "gpt-99-pricing";
const vendor = rate("openai", 1, 5);
const gateway = rate("openrouter", 3, 12);
const time = "2026-12-30T06:00:00Z";
const astra = rate("openai", 8, 40, {
  cache_read_input_token_cost: 0.0000004,
  cache_creation_input_token_cost: 0.000010,
  cache_creation_input_token_cost_above_1hr: 0.000016,
  output_cost_per_reasoning_token: 0.000050,
  input_cost_per_token_above_272k_tokens: 0.000016,
  output_cost_per_token_above_272k_tokens: 0.000060,
  cache_read_input_token_cost_above_272k_tokens: 0.0000008,
  cache_creation_input_token_cost_above_1hr_above_272k_tokens: 0.000032,
  input_cost_per_token_priority: 0.000016,
  output_cost_per_token_priority: 0.000080,
  cache_read_input_token_cost_priority: 0.0000008,
  input_cost_per_token_above_272k_tokens_priority: 0.000032,
  output_cost_per_token_above_272k_tokens_priority: 0.000120,
  input_cost_per_token_flex: 0.000004,
  output_cost_per_token_flex: 0.000020,
});

let dir;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

function setup() {
  dir = mkdtempSync(join(tmpdir(), "litellm-pricing-"));
  const modelsFile = join(dir, "models.json");
  const liteFile = join(dir, "lite.json");
  const reader = createCatalogPricingReader(modelsFile, liteFile);
  const write = (file, source, built, meta) =>
    writeFileSync(file, JSON.stringify({ v: PRICING_VERSION, source, syncedAt: time, ...built, ...meta }));
  return {
    ...reader, modelsFile, liteFile,
    models: (catalog, meta) => write(modelsFile, "models.dev", buildPricing(catalog, ["openrouter"]), meta),
    lite: (raw, meta) => write(liteFile, "litellm", buildLiteLLMPricing(raw), meta),
  };
}

describe("LiteLLM catalog normalization", () => {
  it("converts real field names to dollar rates and isolates service and context tiers", () => {
    const { providers } = buildLiteLLMPricing({ "gpt-6.2-astra": astra });
    const rates = providers.openai["gpt-6.2-astra"];
    expect(rates).toMatchObject({ input: 8, output: 40, reasoning: 50, cache_creation_1h: 16 });
    expect(rates.cached).toBeCloseTo(0.4, 12);
    expect(ratesForPrompt(rates, 272_000)).toMatchObject({ input: 8, output: 40, cache_creation_1h: 16 });
    expect(ratesForPrompt(rates, 272_001)).toMatchObject({ input: 16, output: 60, cache_creation_1h: 32 });
    expect(ratesForPrompt(rates, 272_000, { serviceTier: "priority" })).toMatchObject({ input: 16, output: 80 });
    expect(ratesForPrompt(rates, 272_001, { serviceTier: "priority" })).toMatchObject({ input: 32, output: 120 });
    expect(ratesForPrompt(rates, 272_001, { serviceTier: "flex" })).toMatchObject({ input: 4, output: 20 });
    expect(ratesForPrompt(rates, 272_000, { serviceTier: "unknown" })).toBeNull();
  });

  it("keeps full model identities, and only trusts explicit router rows", () => {
    const raw = {
      [bare]: vendor,
      ["openrouter/" + id]: gateway,
      ["openrouter/" + id + ":free"]: rate("openrouter", 0, 0),
      ["openrouter/" + id + ":tee"]: rate("openrouter", 4, 16),
      ["openrouter/" + id + "-fast"]: rate("openrouter", 6, 24),
      ["openrouter/" + id + "-2026-12-30"]: rate("openrouter", 8, 40),
      "openrouter/openai/unverified": vendor,
      "anthropic/unverified": gateway,
    };
    const table = buildLiteLLMPricing(raw);
    expect(table.providers.openrouter).toEqual({
      [id]: { input: 3, output: 12 }, [id + ":free"]: { input: 0, output: 0 },
      [id + ":tee"]: { input: 4, output: 16 }, [id + "-fast"]: { input: 6, output: 24 },
      [id + "-2026-12-30"]: { input: 8, output: 40 },
    });
    expect(lookupCatalogPricing(table, "openrouter", "anthropic/" + bare)).toBeNull();
    expect(lookupCatalogPricing(table, "codex", "anthropic/" + bare)).toBeNull();
  });

  it("accepts published provider aliases and drops conflicting duplicate identities", () => {
    const table = buildLiteLLMPricing({
      "azure_ai/gpt-astra": rate("azure_ai", 8, 40),
      "azure_ai/gpt-astra-latest": { alias_of: "azure_ai/gpt-astra" },
      "openrouter/openai/gpt-astra": { alias_of: "azure_ai/gpt-astra" },
      [bare]: vendor,
      [id]: rate("openai", 2, 10),
    });
    expect(lookupCatalogPricing(table, "azure_ai", "gpt-astra-latest")).toMatchObject({
      provider: "azure_ai", model: "gpt-astra", rates: { input: 8, output: 40 },
    });
    expect(lookupCatalogPricing(table, "openrouter", "openai/gpt-astra")).toBeNull();
    expect(lookupCatalogPricing(table, "openai", bare)).toBeNull();
  });

  it("rejects malformed, unit-mismatched and non-token rows while preserving explicit zero", () => {
    const raw = {
      [bare]: rate("openai", 0, 0, { cache_read_input_token_cost: 0, output_cost_per_reasoning_token: null }),
      invalid: rate("openai", 1, 5, { input_cost_per_token: "0" }),
      negative: rate("openai", -1, 5),
      overflow: rate("openai", 1, 5, { input_cost_per_token: Number.MAX_VALUE }),
      unit: rate("openai", 1, 5, { unit: "usd_per_million_tokens" }),
      currency: rate("openai", 1, 5, { currency: "EUR" }),
      image: rate("openai", 1, 5, { mode: "image_generation" }),
      noTokenRate: { litellm_provider: "openai", input_cost_per_image: 0.03, output_cost_per_image: 0.07 },
    };
    expect(buildLiteLLMPricing(raw).providers.openai).toEqual({ [bare]: { input: 0, output: 0, cached: 0 } });
  });

  it("reads provider cache-hit prices when the standard cache field is absent", () => {
    const rates = buildLiteLLMPricing({
      "deepseek/deepseek-chat": rate("deepseek", 2, 5, { input_cost_per_token_cache_hit: 0.00000025 }),
    }).providers.deepseek["deepseek-chat"];
    expect(rates.cached).toBeCloseTo(0.25);
  });
});

describe.each(["forward", "reverse"])("normalized LiteLLM aliases in %s order", order => {
  const rows = [
    ["gemini/a", rate("gemini", 1, 1)],
    ["google/b", rate("google", 9, 9)],
    ["gemini/shared", { alias_of: "gemini/a" }],
    ["google/shared", { alias_of: "google/b" }],
  ];
  const build = entries => buildLiteLLMPricing(Object.fromEntries(order === "forward" ? entries : [...entries].reverse()));

  it("drops the shared alias when it has distinct valid targets", () => {
    const table = build(rows);
    expect(table.providers.google).toEqual({ a: { input: 1, output: 1 }, b: { input: 9, output: 9 } });
    expect(lookupCatalogPricing(table, "google", "shared")).toBeNull();
  });

  it("keeps the shared alias when only one target is valid", () => {
    const table = build(rows.filter(([key]) => key !== "google/b"));
    expect(lookupCatalogPricing(table, "google", "shared")).toMatchObject({
      model: "a", rates: { input: 1, output: 1 },
    });
  });

  it("keeps the shared alias when both entries name the same normalized target", () => {
    const table = build([
      ...rows.filter(([key]) => key !== "google/b" && key !== "google/shared"),
      ["google/a", rate("google", 1, 1)],
      ["google/shared", { alias_of: "google/a" }],
    ]);
    expect(lookupCatalogPricing(table, "google", "shared")).toMatchObject({
      model: "a", rates: { input: 1, output: 1 },
    });
  });

  it("uses the exact shared product when the aliases disagree", () => {
    const table = build([...rows, ["shared", rate("google", 4, 5)]]);
    expect(lookupCatalogPricing(table, "google", "shared")).toMatchObject({
      model: "shared", rates: { input: 4, output: 5 },
    });
  });
});

describe("two-source tariff lookup", () => {
  it("prefers custom, then models.dev for gateways and LiteLLM for a manufacturer or subscription", () => {
    const reader = setup();
    reader.models({
      openrouter: { models: { [id]: { cost: { input: 4, output: 16 } } } },
      openai: { models: { [bare]: { cost: { input: 2, output: 10 } } } },
    });
    reader.lite({ [bare]: vendor, ["openrouter/" + id]: gateway }, { version: "r3", validFrom: time });
    const lookup = vi.fn(reader.getCatalogPricing);
    const resolve = createUsageTariffResolver(lookup);
    expect(resolve("openrouter", id, { [id]: { input: 0, output: 0 } })).toMatchObject({
      rates: { input: 0, output: 0 }, pricing: { source: "user", ref: "openrouter/" + id, matched: true },
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(resolve("openrouter", id, { [id]: { input: "", output: 1 } })).toMatchObject({
      rates: { input: 4, output: 16 }, pricing: { source: "models.dev", ref: "openrouter/" + id, kind: "gateway" },
    });
    for (const provider of ["openai", "codex"]) {
      expect(resolve(provider, id)).toMatchObject({
        rates: { input: 1, output: 5 },
        pricing: { source: "litellm", kind: "vendor", version: "r3", validFrom: time, ref: id },
      });
    }
    expect(resolve("codex", id).pricing.apiEquivalent).toBe(true);
    expect(resolve("openrouter", "openai/gpt-6.2-astra").pricing.matched).toBe(false);
  });

  it("selects published service tiers and keeps an unknown service tier unmatched", () => {
    const reader = setup();
    reader.lite({ "gpt-6.2-astra": astra });
    const resolve = createUsageTariffResolver(reader.getCatalogPricing);
    const result = resolve("codex", "gpt-6.2-astra", null, { serviceTier: "priority" });
    expect(result).toMatchObject({
      rates: { input: 16, output: 80 }, pricing: { source: "litellm", serviceTier: "priority" },
    });
    expect(calculateCostFromTokens({ prompt_tokens: 300_000 }, result.rates)).toBeCloseTo(9.6);
    expect(resolve("codex", "gpt-6.2-astra", null, { serviceTier: "unknown" }).pricing.matched).toBe(false);
  });

  it("falls back only to a usable same-identity row and rejects version 1 intermediary keys", () => {
    const reader = setup();
    const old = { v: 1, providers: { openrouter: { [bare]: { input: 99, output: 99 } } } };
    reader.models({}, old);
    expect(lookupCatalogPricing(old, "openrouter", bare)).toBeNull();
    reader.lite({ [bare]: vendor, ["openrouter/" + id]: gateway });
    expect(reader.getCatalogPricing("openrouter", id)).toMatchObject({ source: "litellm", rates: { input: 3 } });
    reader.models({}, { providers: { openrouter: { [id]: { input: null, output: -1 } } } });
    expect(reader.getCatalogPricing("openrouter", id)).toMatchObject({ source: "litellm" });
    reader.lite({ [bare]: vendor });
    expect(reader.getCatalogPricing("openrouter", id)).toBeNull();
  });

  it("retains independent last valid sources and recovers after invalid replacements", () => {
    const reader = setup();
    reader.models({ openai: { models: { [bare]: { cost: { input: 2, output: 10 } } } } });
    reader.lite({ [bare]: vendor });
    expect(reader.getCatalogPricing("codex", bare)).toMatchObject({ source: "litellm" });
    writeFileSync(reader.liteFile, "{");
    expect(reader.getCatalogPricing("codex", bare)).toMatchObject({ source: "litellm" });
    reader.lite({}, { source: "models.dev" });
    expect(reader.getPricingCatalogInfo()).toMatchObject({ live: { syncedAt: time }, litellm: { syncedAt: time } });
    rmSync(reader.liteFile);
    expect(reader.getCatalogPricing("codex", bare)).toMatchObject({ source: "models.dev", rates: { input: 2 } });
    reader.lite({ [bare]: rate("openai", 5, 10) });
    expect(reader.getCatalogPricing("codex", bare)).toMatchObject({ source: "litellm", rates: { input: 5 } });
  });

  it("rejects a gateway shorthand for conflicting makers across the two sources", () => {
    const reader = setup();
    reader.models({ openrouter: { models: { [id]: { cost: { input: 4, output: 16 } } } } });
    reader.lite({ ["openrouter/acme/" + bare]: gateway });
    expect(reader.getCatalogPricing("openrouter", bare)).toBeNull();
    expect(reader.getCatalogPricing("openrouter", id)).toMatchObject({ source: "models.dev", model: id });
  });
});

describe.each(["forward", "reverse"])("hosted LiteLLM pricing in %s order", order => {
  const rows = [
    ["meta/x", rate("meta", 1, 5)],
    ["nvidia/x", rate("nvidia", 2, 10)],
    ["openrouter/nvidia/x", rate("openrouter", 3, 12)],
  ];
  const rawCatalog = entries => Object.fromEntries(order === "forward" ? entries : [...entries].reverse());

  it("uses the exact tariff for each provider and the manufacturer tariff for subscriptions", () => {
    const reader = setup();
    reader.lite(rawCatalog([
      ...rows,
      ["nvidia/meta/x", rate("nvidia", 4, 16)],
      ["openrouter/meta/x", rate("openrouter", 8, 32)],
    ]));
    const resolve = createUsageTariffResolver(reader.getCatalogPricing);

    expect(resolve("nvidia", "meta/x")).toMatchObject({
      rates: { input: 4, output: 16 },
      pricing: { source: "litellm", kind: "vendor", matched: true, ref: "nvidia/meta/x" },
    });
    expect(resolve("openrouter", "meta/x")).toMatchObject({
      rates: { input: 8, output: 32 },
      pricing: { source: "litellm", kind: "gateway", matched: true, ref: "openrouter/meta/x" },
    });
    expect(resolve("muse-web", "meta/x")).toMatchObject({
      rates: { input: 1, output: 5 },
      pricing: { source: "litellm", kind: "vendor", matched: true, ref: "meta/x", apiEquivalent: true },
    });
  });

  it("leaves an unmatched qualified model unpriced despite same-leaf rows", () => {
    const reader = setup();
    reader.lite(rawCatalog(rows));
    const resolve = createUsageTariffResolver(reader.getCatalogPricing);

    expect(resolve("nvidia", "x")).toMatchObject({ rates: { input: 2, output: 10 } });
    for (const provider of ["nvidia", "openrouter"]) {
      expect(resolve(provider, "meta/x")).toMatchObject({ rates: null, pricing: { matched: false } });
    }
  });
});

describe("context and cache cost calculation", () => {
  it("uses a legacy context threshold only when no explicit context schedule is published", () => {
    const above = { input: 4, output: 20 };
    const cost = { input: 2, output: 10, context_over_200k: above };
    expect(toRates(cost).tiers).toEqual([{ above: 200_000, ...above }]);
    expect(toRates({
      ...cost, tiers: [{ ...above, tier: { type: "context", size: 272_000 } }],
    }).tiers).toEqual([{ above: 272_000, ...above }]);
  });

  it("prices one-hour writes and reasoning as subsets, including deliberate zero rates", () => {
    const rates = { input: 2, output: 10, cached: 0, cache_creation: 3, cache_creation_1h: 5, reasoning: 0 };
    const tokens = {
      prompt_tokens: 1000, cached_tokens: 150, cache_creation_input_tokens: 50,
      cache_creation_1h_input_tokens: 20, completion_tokens: 200, reasoning_tokens: 40,
    };
    expect(calculateCostFromTokens(tokens, rates)).toBeCloseTo((800 * 2 + 30 * 3 + 20 * 5 + 160 * 10) / 1e6, 12);
    expect(calculateCostFromTokens({ ...tokens, cache_creation_1h_input_tokens: 60 }, rates))
      .toBeCloseTo((800 * 2 + 50 * 5 + 160 * 10) / 1e6, 12);
    expect(calculateCostFromTokens({ ...tokens, completion_tokens: 0, output_tokens: 99 }, rates))
      .toBeCloseTo((800 * 2 + 30 * 3 + 20 * 5) / 1e6, 12);
  });
});

describe("catalog identity safeguards", () => {
  it("rejects conflicting provider IDs and cross-product aliases even on disk", () => {
    const model = { cost: { input: 1, output: 2 } };
    expect(buildPricing({ openai: { id: "other", models: { [bare]: model } } }).providers).toEqual({});
    const raw = { ["openrouter/" + id]: gateway };
    const aliases = [id + ":free", id + ":tee", id + "-fast", id + "-pro", id + "-flex",
      id + "-20261201", id + "-2026-12-01", "other/" + bare];
    for (const alias of aliases) raw["openrouter/" + alias] = { alias_of: "openrouter/" + id };
    const table = buildLiteLLMPricing(raw);
    expect(Object.keys(table.providers.openrouter)).toEqual([id]);
    for (const alias of aliases) {
      table.providers.openrouter[alias] = { aliasOf: id };
      expect(lookupCatalogPricing(table, "openrouter", alias)).toBeNull();
    }
  });

  it("keeps the last valid file when sync metadata or provider tables are malformed", () => {
    const reader = setup();
    reader.lite({ [bare]: vendor });
    expect(reader.getCatalogPricing("codex", bare)?.rates.input).toBe(1);
    for (const meta of [{ syncedAt: "broken" }, { providers: { openai: [] } }, { unit: "usd_per_token" }]) {
      reader.lite({ [bare]: rate("openai", 99, 99) }, meta);
      reader.invalidatePricingCatalog();
      expect(reader.getCatalogPricing("codex", bare)?.rates.input).toBe(1);
    }
  });
});
