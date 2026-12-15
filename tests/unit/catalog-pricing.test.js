import { describe, expect, it } from "vitest";
import {
  buildPricing,
  lookupCatalogPricing,
  modelIdCandidates,
  vendorForModel,
  toRates,
} from "../../open-sse/providers/catalogPricing.js";
import { calculateCostFromTokens, ratesForPrompt } from "../../open-sse/providers/pricing.js";
import { getCatalogPricing } from "../../open-sse/providers/catalogPricingFile.js";

// Trimmed models.dev shape.
const CATALOG = {
  openai: {
    models: {
      "gpt-6.2-astra": {
        cost: {
          input: 8, output: 40, cache_read: 0.4, cache_write: 10,
          tiers: [{ input: 16, output: 60, cache_read: 0.8, cache_write: 20, tier: { type: "context", size: 272000 } }],
        },
      },
      "gpt-6.2-sol": { cost: { input: 2, output: 10, cache_read: 0.1 } },
    },
  },
  anthropic: { models: { "claude-opus-4-6": { cost: { input: 5, output: 25, cache_read: 0.5, cache_write: 6.25 } } } },
  openrouter: {
    models: {
      "openai/gpt-6.2-sol": { cost: { input: 2.2, output: 11 } },
      "acme/free-model:free": { cost: { input: 0, output: 0 } },
    },
  },
  deepseek: { models: { "deepseek-reasoner": { cost: { input: 0.28, output: 0.42, reasoning: 0.84 } } } },
  "github-copilot": { models: { "gpt-6.2-sol": { cost: { input: 0, output: 0 } } } },
  unrelated: { models: { x: { cost: { input: 1, output: 1 } } } },
};

const TABLE = buildPricing(CATALOG, ["openrouter", "codex", "github", "deepseek"]);

describe("models.dev price table", () => {
  it("keeps vendors and registry-mapped gateways, drops the rest", () => {
    expect(Object.keys(TABLE.providers).sort()).toEqual(
      ["anthropic", "deepseek", "github-copilot", "openai", "openrouter"].sort(),
    );
  });

  it("converts cost blocks, including context tiers", () => {
    expect(toRates(CATALOG.openai.models["gpt-6.2-astra"].cost)).toEqual({
      input: 8, output: 40, cached: 0.4, cache_creation: 10,
      tiers: [{ above: 272000, input: 16, output: 60, cached: 0.8, cache_creation: 20 }],
    });
    expect(toRates({ input: 1 })).toBeNull();
  });
});

describe("price lookup", () => {
  it("prices Codex (subscription) traffic at OpenAI list price", () => {
    const hit = lookupCatalogPricing(TABLE, "codex", "gpt-6.2-astra");
    expect(hit).toMatchObject({ provider: "openai", model: "gpt-6.2-astra", kind: "vendor" });
    expect(hit.rates.input).toBe(8);
  });

  it("never uses a subscription gateway's $0 row (Copilot)", () => {
    expect(lookupCatalogPricing(TABLE, "github", "gpt-6.2-sol")).toMatchObject({ provider: "openai", kind: "vendor" });
  });

  it("uses a metered gateway's own price, including a deliberate $0", () => {
    expect(lookupCatalogPricing(TABLE, "openrouter", "openai/gpt-6.2-sol").rates.input).toBe(2.2);
    expect(lookupCatalogPricing(TABLE, "openrouter", "acme/free-model:free").rates).toMatchObject({ input: 0, output: 0 });
  });

  it("falls back to the vendor when the gateway does not list the model", () => {
    expect(lookupCatalogPricing(TABLE, "openrouter", "anthropic/claude-opus-4.6")).toMatchObject({
      provider: "anthropic", model: "claude-opus-4-6", kind: "vendor",
    });
  });

  it("normalizes dots, effort suffixes and date stamps", () => {
    expect(modelIdCandidates("claude-opus-4.6-thinking-high")).toContain("claude-opus-4-6");
    expect(modelIdCandidates("gpt-6.2-astra-xhigh")).toContain("gpt-6.2-astra");
    expect(modelIdCandidates("claude-opus-4-6-20260101")).toContain("claude-opus-4-6");
    // separately priced products are not collapsed
    expect(modelIdCandidates("gpt-6.2-astra-pro")).not.toContain("gpt-6.2-astra");
  });

  it("infers the vendor from the model id", () => {
    expect(vendorForModel("gpt-6.2-sol")).toBe("openai");
    expect(vendorForModel("o3-mini")).toBe("openai");
    expect(vendorForModel("anthropic/claude-sonnet-4.6")).toBe("anthropic");
    expect(vendorForModel("gemini-2.5-pro")).toBe("google");
    expect(vendorForModel("llama-3.3-70b")).toBeNull();
  });

  it("returns null for unknown models", () => {
    expect(lookupCatalogPricing(TABLE, "codex", "mystery-model")).toBeNull();
  });
});

describe("bundled snapshot", () => {
  it("prices the production Codex models without a network sync", () => {
    const astra = getCatalogPricing("codex", "gpt-6.2-astra");
    const sol = getCatalogPricing("codex", "gpt-6.2-sol");
    expect(astra?.rates).toMatchObject({ input: 8, output: 40, cached: 0.4 });
    expect(sol?.rates).toMatchObject({ input: 2, output: 10, cached: 0.1 });
  });
});

describe("cost formula", () => {
  const rates = toRates(CATALOG.openai.models["gpt-6.2-astra"].cost);

  it("does not charge reasoning on top of completion tokens", () => {
    // completion_tokens already contains the 600 reasoning tokens
    const cost = calculateCostFromTokens({ prompt_tokens: 1000, completion_tokens: 1000, reasoning_tokens: 600 }, rates);
    expect(cost).toBeCloseTo((1000 * 8 + 1000 * 40) / 1e6, 10);
  });

  it("re-prices only the reasoning share when a reasoning rate exists", () => {
    const r = toRates(CATALOG.deepseek.models["deepseek-reasoner"].cost);
    const cost = calculateCostFromTokens({ prompt_tokens: 0, completion_tokens: 1000, reasoning_tokens: 400 }, r);
    expect(cost).toBeCloseTo((600 * 0.42 + 400 * 0.84) / 1e6, 10);
  });

  it("charges cache reads and writes at their own rates", () => {
    const cost = calculateCostFromTokens(
      { prompt_tokens: 10000, cached_tokens: 6000, cache_creation_input_tokens: 1000, completion_tokens: 0 },
      rates,
    );
    expect(cost).toBeCloseTo((3000 * 8 + 6000 * 0.4 + 1000 * 10) / 1e6, 10);
  });

  it("switches to the long-context tier above its threshold", () => {
    expect(ratesForPrompt(rates, 272000).input).toBe(8);
    expect(ratesForPrompt(rates, 272001)).toMatchObject({ input: 16, output: 60, cached: 0.8 });
    const cost = calculateCostFromTokens({ prompt_tokens: 300000, completion_tokens: 1000 }, rates);
    expect(cost).toBeCloseTo((300000 * 16 + 1000 * 60) / 1e6, 10);
  });

  it("is zero without rates or tokens", () => {
    expect(calculateCostFromTokens(null, rates)).toBe(0);
    expect(calculateCostFromTokens({ prompt_tokens: 10 }, null)).toBe(0);
  });
});
