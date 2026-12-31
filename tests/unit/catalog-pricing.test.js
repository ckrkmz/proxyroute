import { afterAll, describe, expect, it, vi } from "vitest";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  buildPricing,
  lookupCatalogPricing,
  vendorForModel,
  toRates,
} from "../../open-sse/providers/catalogPricing.js";
import { calculateCostFromTokens, getPricingForModel, ratesForPrompt } from "../../open-sse/providers/pricing.js";
import { getCatalogPricing, invalidatePricingCatalog, PRICING_FILE } from "../../open-sse/providers/catalogPricingFile.js";
import { createCatalogPricingReader, PRICING_VERSION } from "../../open-sse/providers/catalogPricingReader.js";
import { priceMeasuredUsage, resolveHistoricalTariff } from "@/lib/db/repos/usagePricing.js";
import { createUsageTariffResolver, resolveUsageTariff } from "../../open-sse/providers/usageTariff.js";
import { canonicalizeUsage, extractUsage, mergeUsage } from "../../open-sse/utils/usageTracking.js";
import { parseUsageRange } from "@/lib/usage/range.js";
import snapshot from "../../open-sse/providers/pricingSnapshot.json";
import collisions from "../fixtures/pricing/openrouter-collisions.json";
import usageExample from "../fixtures/pricing/usage-example.json";

const dataDir = await vi.hoisted(async () => {
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "catalog-pricing-"));
  vi.stubEnv("DATA_DIR", dir);
  return dir;
});

let db;
afterAll(() => {
  if (db) {
    db.close();
    delete global._dbAdapter;
  }
  rmSync(dataDir, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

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
  it("uses only an exact hosted product for a different publisher's namespace", () => {
    const id = "meta/llama-3.3-70b-instruct";
    const hosted = { input: 3, output: 6 };
    const table = buildPricing({
      nvidia: { models: { [id]: { cost: hosted }, x: { cost: hosted } } },
      meta: { models: { "llama-3.3-70b-instruct": { cost: { input: 1, output: 2 } } } },
      openrouter: { models: { [id]: { cost: { input: 0, output: 0 } } } },
    }, ["nvidia", "openrouter"]);
    expect(lookupCatalogPricing(table, "nvidia", id)).toMatchObject({ provider: "nvidia", model: id, rates: hosted });
    expect(lookupCatalogPricing(table, "nvidia", "meta/x")).toBeNull();
    expect(lookupCatalogPricing(table, "openrouter", id).rates.input).toBe(0);
    for (const provider of ["codex", "claude", "github"]) {
      expect(lookupCatalogPricing(table, provider, id)).toMatchObject({ provider: "meta", rates: { input: 1, output: 2 } });
    }
  });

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

  it("keeps OpenRouter unpriced without its own row, even for an exact manufacturer ID", () => {
    expect(lookupCatalogPricing(TABLE, "anthropic", "anthropic/claude-opus-4-6"))
      .toMatchObject({ provider: "anthropic", model: "claude-opus-4-6" });
    expect(lookupCatalogPricing(TABLE, "openrouter", "anthropic/claude-opus-4-6")).toBeNull();
    expect(lookupCatalogPricing(TABLE, "openrouter", "openai/gpt-6.2-astra")).toBeNull();
  });

  it("requires a published rate for dated, fast, Pro, Flex and effort variants", () => {
    expect(lookupCatalogPricing(TABLE, "codex", "gpt-6.2-astra")?.rates.input).toBe(8);
    for (const suffix of ["-20261201", "-2026-12-01", "-fast", "-pro", "-flex", "-xhigh", ":free", ":tee"]) {
      expect(lookupCatalogPricing(TABLE, "codex", "gpt-6.2-astra" + suffix), suffix).toBeNull();
    }
    expect(lookupCatalogPricing(TABLE, "claude", "claude-opus-4.6")).toBeNull();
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
  it("resolves every exact product in its own provider table", () => {
    const mismatches = [];
    const reader = createCatalogPricingReader();
    for (const [provider, rows] of Object.entries(snapshot.providers)) {
      for (const [model, rates] of Object.entries(rows)) {
        const hit = reader.getCatalogPricing(provider, model);
        if (hit?.provider !== provider || hit.model !== model ||
            hit.rates.input !== rates.input || hit.rates.output !== rates.output) {
          mismatches.push([provider, model]);
        }
      }
    }
    expect(mismatches).toEqual([]);
  });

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

const { pairs } = collisions;
const orders = ["queried row first", "first-written row first"];
const paid = { input: 2, output: 10 };
const free = { input: 0, output: 0 };
const unknownModel = "deepseek-lab-unknown-9999";

const catalogRows = rows => Object.fromEntries(rows.map(({ id, cost }) => [id, { cost }]));
const openrouterTable = rows => buildPricing({ openrouter: { models: catalogRows(rows) } }, ["openrouter"]);
const openrouterHit = rates => ({ provider: "openrouter", kind: "gateway", rates });

function writePricing(file, catalog) {
  writeFileSync(file, JSON.stringify({
    v: PRICING_VERSION,
    source: "models.dev",
    syncedAt: "2026-11-24T08:00:00.000Z",
    ...buildPricing(catalog, ["openrouter", "codex"]),
  }));
}

describe("A. OpenRouter fixture integrity", () => {
  it("preserves all 34 numbered collisions and their price directions", () => {
    expect(pairs.map(({ no }) => no)).toEqual(Array.from({ length: 34 }, (_, index) => index + 1));
    const costs = new Map();
    const directions = { freeAsPaid: 0, paidAsFree: 0, paidAsPaid: 0 };
    const shortName = id => id.split("/").at(-1).split(":")[0];
    const isFree = cost => cost.input === 0 && cost.output === 0;
    for (const { id, cost, first } of pairs) {
      expect(id).not.toBe(first.id);
      expect(shortName(id)).toBe(shortName(first.id));
      expect(cost).not.toEqual(first.cost);
      for (const row of [{ id, cost }, first]) {
        expect(row.id.trim()).not.toBe("");
        for (const rate of [row.cost.input, row.cost.output]) {
          expect(Number.isFinite(rate)).toBe(true);
          expect(rate).toBeGreaterThanOrEqual(0);
        }
        if (costs.has(row.id)) expect(row.cost).toEqual(costs.get(row.id));
        costs.set(row.id, row.cost);
      }
      if (isFree(cost)) directions.freeAsPaid++;
      else if (isFree(first.cost)) directions.paidAsFree++;
      else directions.paidAsPaid++;
    }
    expect(directions).toEqual({ freeAsPaid: 5, paidAsFree: 5, paidAsPaid: 24 });
  });
});

describe("B. Two-row OpenRouter catalogs", () => {
  const cases = pairs.flatMap(({ no, id, cost, first }) => orders.map((order, index) => {
    const rows = [{ id, cost }, first];
    return { no, id, order, rows: index ? rows.reverse() : rows };
  }));

  it.each(cases)("#$no $id ($order) keeps both full-id prices", ({ rows }) => {
    const table = openrouterTable(rows);
    for (const { id, cost } of rows) {
      expect.soft(lookupCatalogPricing(table, "openrouter", id), id).toMatchObject(openrouterHit(cost));
    }
  });
});

describe("C. Complete OpenRouter collision catalog", () => {
  const rows = [...new Map(pairs.flatMap(({ id, cost, first }) =>
    [[id, { id, cost }], [first.id, first]])).values()];

  it.each(["forward", "reversed"])("keeps every full-id price in %s order", order => {
    const table = openrouterTable(order === "forward" ? rows : [...rows].reverse());
    for (const { id, cost } of rows) {
      expect.soft(lookupCatalogPricing(table, "openrouter", id), id).toMatchObject(openrouterHit(cost));
    }
  });
});

describe("D. Maker-qualified ids", () => {
  const rows = [{ id: "acme/nova-1", cost: paid }, { id: "zenith/nova-1", cost: { input: 4, output: 20 } }];

  it.each(["forward", "reversed"])("prices full ids and rejects the ambiguous bare name in %s order", order => {
    const table = openrouterTable(order === "forward" ? rows : [...rows].reverse());
    for (const { id, cost } of rows) {
      expect.soft(lookupCatalogPricing(table, "openrouter", id), id).toMatchObject(openrouterHit(cost));
    }
    expect.soft(lookupCatalogPricing(table, "openrouter", "nova-1")).toBeNull();
  });

  it("resolves the bare name when only one maker lists it", () => {
    expect(lookupCatalogPricing(openrouterTable([rows[0]]), "openrouter", "nova-1"))
      .toMatchObject(openrouterHit(paid));
  });

  it("rejects a different explicit maker when only one maker lists the model", () => {
    expect(lookupCatalogPricing(openrouterTable([rows[0]]), "openrouter", "zenith/nova-1")).toBeNull();
  });
});

describe("E. Unlisted price variants", () => {
  it.each(["openrouter", "openai"].flatMap(provider => [":free", ":tee"].map(variant => [provider, variant])))(
    "does not use the %s paid row for an unlisted %s id", (provider, variant) => {
      const id = provider === "openrouter" ? "openai/gpt-99-variant" : "gpt-99-variant";
      const table = buildPricing({ [provider]: { models: catalogRows([{ id, cost: paid }]) } }, ["openrouter"]);
      expect(lookupCatalogPricing(table, "openrouter", "openai/gpt-99-variant" + variant)).toBeNull();
    },
  );

  it("does not use the free row for an unlisted paid id", () => {
    const table = openrouterTable([{ id: "openai/gpt-99-variant:free", cost: free }]);
    expect(lookupCatalogPricing(table, "openrouter", "openai/gpt-99-variant")).toBeNull();
  });
});

describe("F. Explicit zero pricing", () => {
  it.each(["acme/zero-nova:free", "acme/zero-nova"])("converts and resolves an explicit free rate for %s", id => {
    expect(toRates(free)).toMatchObject(free);
    expect(lookupCatalogPricing(openrouterTable([{ id, cost: free }]), "openrouter", id))
      .toMatchObject(openrouterHit(free));
  });
});

describe("G. Invalid catalog prices", () => {
  const invalid = [
    ["empty string", ""], ["whitespace", "  "], ["null", null], ["undefined", undefined],
    ["non-numeric string", "abc"], ["NaN", NaN], ["Infinity", Infinity], ["negative", -1],
  ];
  const requiredFields = ["input", "output"];

  it.each(requiredFields.flatMap(field => invalid.map(([name, value]) => [field, name, value])))(
    "rejects %s pricing supplied as %s", (field, _name, value) => {
      const cost = { ...paid, [field]: value };
      const table = openrouterTable([{ id: "acme/invalid", cost }, { id: "acme/valid", cost: paid }]);
      expect.soft(toRates(cost)).toBeNull();
      expect.soft(lookupCatalogPricing(table, "openrouter", "acme/invalid")).toBeNull();
      expect(lookupCatalogPricing(table, "openrouter", "acme/valid")).toMatchObject(openrouterHit(paid));
    },
  );

  const optionalFields = [["cache_read", "cached"], ["cache_write", "cache_creation"], ["reasoning", "reasoning"]];
  it.each(optionalFields.flatMap(([field, rate]) => ["", null, -1].map(value => [field, value, rate])))(
    "does not convert invalid %s (%j) to a rate", (field, value, rate) => {
      expect(toRates({ ...paid, [field]: value })?.[rate]).toBeUndefined();
    },
  );

  it.each(requiredFields.flatMap(field => ["", -1].map(value => [field, value])))(
    "rejects a malformed context tier with %s supplied as %j", (field, value) => {
      const malformed = { ...paid, [field]: value, tier: { type: "context", size: 128000 } };
      const sibling = { input: 4, output: 20, tier: { type: "context", size: 256000 } };
      const validTier = { above: 256000, input: 4, output: 20 };
      const rates = toRates({ ...paid, tiers: [malformed, sibling] });
      expect(rates === null ? [validTier] : rates?.tiers).toEqual([validTier]);
    },
  );
});

describe("H. Missing catalog tariff", () => {
  it.each(["deepseek", "openrouter"])("does not assign a family tariff for an unknown %s model", provider => {
    const file = join(dataDir, `missing-${provider}.json`);
    writePricing(file, CATALOG);
    const reader = createCatalogPricingReader(file);
    const resolve = createUsageTariffResolver(reader.getCatalogPricing);
    expect(resolve(provider, unknownModel)).toMatchObject({ rates: null, pricing: { matched: false } });
  });
});

describe("I. Exact user prices", () => {
  const id = "acme/override-nova";
  const freeId = id + ":free";

  it("prefers the exact user override, including zero, without applying it to the free variant", () => {
    const file = join(dataDir, "override.json");
    writePricing(file, { openrouter: { models: catalogRows([{ id, cost: paid }, { id: freeId, cost: free }]) } });
    const resolve = createUsageTariffResolver(createCatalogPricingReader(file).getCatalogPricing);
    const custom = { input: 5, output: 25 };
    expect(resolve("openrouter", id, { [id]: custom })).toMatchObject({ rates: custom, pricing: { source: "user" } });
    expect(resolve("openrouter", id, { [id]: free })).toMatchObject({ rates: free, pricing: { source: "user" } });
    expect(resolve("openrouter", freeId, { [id]: custom }))
      .toMatchObject({ rates: free, pricing: { source: "models.dev" } });
  });
});

describe("J. Live prices for new models", () => {
  it("uses catalog-only prices and picks up a later addition with the same reader", () => {
    const file = join(dataDir, "new-models.json");
    const vendorId = "gpt-99-nova";
    const gatewayId = "zenith-labs/nebula-99";
    const addedId = "zenith-labs/comet-99";
    const gatewayCost = { input: 3, output: 12 };
    const catalog = {
      openai: { models: { [vendorId]: { cost: paid } } },
      openrouter: { models: { [gatewayId]: { cost: gatewayCost } } },
    };
    writePricing(file, catalog);
    const reader = createCatalogPricingReader(file);
    const resolve = createUsageTariffResolver(reader.getCatalogPricing);

    expect(getPricingForModel("codex", vendorId)).toBeNull();
    expect(getPricingForModel("openrouter", gatewayId)).toBeNull();
    expect(resolve("codex", vendorId)).toMatchObject({ rates: paid, pricing: { source: "models.dev" } });
    expect(resolve("openrouter", gatewayId)).toMatchObject({ rates: gatewayCost, pricing: { source: "models.dev" } });

    expect(resolve("openrouter", addedId).rates).toBeNull();
    catalog.openrouter.models[addedId] = { cost: paid };
    writePricing(file, catalog);
    reader.invalidatePricingCatalog();
    expect(resolve("openrouter", addedId)).toMatchObject({ rates: paid, pricing: { source: "models.dev" } });
  });
});

describe("K. Canonical token billing", () => {
  it.each(Object.entries(usageExample.events))("normalizes and prices the %s stream", (provider, events) => {
    const usage = events.map(extractUsage).reduce(mergeUsage, null);
    const tokens = canonicalizeUsage(usage);
    const reasoning = provider === "openai-compatible" ? { reasoning_tokens: usageExample.reasoning } : {};
    expect(tokens).toEqual({ ...usageExample.expectedTokens, ...reasoning });

    const { prompt_tokens, cached_tokens, cache_creation_input_tokens, completion_tokens } = tokens;
    const uncached = prompt_tokens - cached_tokens - cache_creation_input_tokens;
    expect([uncached, cached_tokens, cache_creation_input_tokens, completion_tokens]).toEqual([800, 150, 50, 200]);

    expect(calculateCostFromTokens(tokens, toRates(usageExample.cost))).toBeCloseTo(0.003755, 12);
    const { input, output, cache_read, cache_write } = usageExample.cost;
    const parts = uncached * input + cached_tokens * cache_read + cache_creation_input_tokens * cache_write + completion_tokens * output;
    expect(parts / 1e6).toBeCloseTo(usageExample.expectedCost, 12);
  });
});

describe("L. Tariff and measurement coverage", () => {
  it("counts missing tariffs separately from missing measurements and preserves measured tokens", async () => {
    const { getAdapter } = await import("@/lib/db/driver.js");
    const { saveRequestUsage } = await import("@/lib/db/repos/usageRepo.js");
    const { createUsageReports } = await import("@/lib/db/repos/usageAnalyticsRepo.js");
    db = await getAdapter();

    const freeId = "acme/report-nova:free";
    const paidId = "acme/report-comet";
    const tokens = { prompt_tokens: 31, completion_tokens: 19 };
    const entries = [
      { requestId: "free", provider: "openrouter", model: freeId, tokens: { prompt_tokens: 5, completion_tokens: 4 } },
      { requestId: "unknown", provider: "deepseek", model: unknownModel, tokens },
      { requestId: "unmeasured", provider: "openrouter", model: paidId, usageReported: false },
    ];

    writePricing(PRICING_FILE, { openrouter: { models: catalogRows([{ id: freeId, cost: free }, { id: paidId, cost: paid }]) } });
    invalidatePricingCatalog();
    try {
      for (const entry of entries) {
        await saveRequestUsage({ ...entry, timestamp: "2026-11-24T08:00:00.000Z" });
      }

      const rows = db.all("SELECT requestId, cost, tokens, meta FROM usageHistory ORDER BY id");
      expect(rows.map(row => row.requestId)).toEqual(["free", "unknown", "unmeasured"]);
      const byId = Object.fromEntries(rows.map(row => [row.requestId, { ...row, meta: JSON.parse(row.meta) }]));
      expect.soft(byId.free, "free").toMatchObject({
        cost: 0, meta: { usageReported: true, pricing: { source: "models.dev" } },
      });
      expect.soft(byId.free.meta.pricing?.matched, "free tariff").not.toBe(false);
      expect.soft(byId.unknown.meta, "unknown").toMatchObject({
        usageReported: true, pricing: { matched: false },
      });
      expect.soft(byId.unmeasured.meta, "unmeasured").toMatchObject({ usageReported: false });
      expect.soft(byId.unmeasured.meta.pricing?.matched, "unmeasured tariff").not.toBe(false);
      expect.soft(JSON.parse(byId.unknown.tokens), "unknown tokens").toMatchObject(tokens);

      const range = parseUsageRange(new URLSearchParams("period=all"));
      const report = createUsageReports(db).analytics(range);
      expect.soft(report.totals).toMatchObject({ requests: 3, usageUnreported: 1, inputTokens: 36, outputTokens: 23 });
      expect.soft(report.measurements).toMatchObject({ missingTariffs: 1, usageUnreported: 1, unknownCosts: 2 });
      expect(report.breakdowns.model.find(row => row.name === unknownModel)).toMatchObject({ tokens: 50 });
    } finally {
      rmSync(PRICING_FILE, { force: true });
      invalidatePricingCatalog();
    }
  });
});

describe("Provider-specific standard service tiers", () => {
  const model = "gemini-test";
  const base = { input: 1, output: 2 };
  const tokens = { prompt_tokens: 100, completion_tokens: 10 };
  const at = "2026-01-01T00:00:00.000Z";

  it.each([
    ["gemini", "google", "ON_DEMAND"],
    ["google", "google", "ON_DEMAND"],
    ["groq", "groq", "on_demand"],
  ])("prices %s consistently across overrides, both catalogs and history", (provider, upstream, serviceTier) => {
    const options = Object.freeze({ serviceTier, at });
    const check = (tariff, source, cost = 0.00012) => {
      expect(tariff?.pricing).toMatchObject({ matched: true, source, serviceTier });
      expect(priceMeasuredUsage(tokens, tariff, serviceTier)).toMatchObject({
        cost, costStatus: cost ? "priced" : "free",
      });
    };
    check(resolveUsageTariff(provider, model, { [model]: base }, null, options), "user");
    for (const source of ["litellm", "models.dev"]) {
      const file = join(dataDir, provider + source + ".json");
      writeFileSync(file, JSON.stringify({ v: PRICING_VERSION, source, syncedAt: at,
        providers: { [upstream]: { [model]: base } } }));
      const reader = source === "litellm" ? createCatalogPricingReader(null, file) : createCatalogPricingReader(file);
      const resolve = createUsageTariffResolver(reader.getCatalogPricing);
      check(resolve(provider, model, null, options), source);
      check(resolve(provider, model, { [model]: free }, options), "user", 0);
      check(resolveHistoricalTariff({ all: () => [] }, provider, model, options,
        (_, name, vendor, id) => name === source && vendor === upstream && id === model
          ? { rates: base, effectiveFrom: at, version: 1 } : null), source);
    }
  });

  it("preserves the selected tier without applying it twice or relabeling it", () => {
    const table = { providers: { groq: { [model]: { ...base, serviceTiers: { on_demand: free } } } } };
    const options = { serviceTier: "on_demand" };
    const hit = lookupCatalogPricing(table, "groq", model, options);
    const tariff = resolveUsageTariff("groq", model, null, hit);
    expect(tariff.pricing.serviceTier).toBe(options.serviceTier);
    expect(priceMeasuredUsage(tokens, tariff, options.serviceTier)).toMatchObject({ cost: 0, costStatus: "free" });
    expect(resolveUsageTariff("groq", model, null, hit, { serviceTier: "flex" }).rates).toBeNull();
    const raw = lookupCatalogPricing(table, "groq", model);
    expect(resolveUsageTariff("groq", model, null, raw, options).rates).toEqual(free);
    expect(resolveUsageTariff("groq", model, null, raw, { serviceTier: "unknown" }).rates).toBeNull();
  });

  it("keeps explicit rates and applies the higher context rate only above 200k", () => {
    const rates = { ...base, tiers: [{ above: 200000, input: 3, output: 4 }],
      serviceTiers: { ON_DEMAND: { input: 5, output: 6 }, priority: free } };
    const table = { providers: { google: { [model]: rates } } };
    const resolve = createUsageTariffResolver((...args) => lookupCatalogPricing(table, ...args));
    for (const custom of [null, { [model]: rates }]) {
      expect(resolve("gemini", model, custom, { serviceTier: "ON_DEMAND" }).rates).toEqual({ input: 5, output: 6 });
      expect(resolve("gemini", model, custom, { serviceTier: "priority" }).rates).toEqual(free);
    }
    delete rates.serviceTiers.ON_DEMAND;
    const tariff = resolve("gemini", model, null, { serviceTier: "ON_DEMAND" });
    expect(ratesForPrompt(tariff.rates, 200000)).toMatchObject(base);
    expect(ratesForPrompt(tariff.rates, 200001)).toMatchObject({ input: 3, output: 4 });
  });

  it("only accepts documented provider and tier pairs", () => {
    const table = { providers: Object.fromEntries(["google", "groq", "openai"].map(id => [id, { [model]: base }])) };
    const resolve = createUsageTariffResolver((...args) => lookupCatalogPricing(table, ...args));
    for (const provider of ["gemini", "groq", "openai", "cursor"]) {
      for (const serviceTier of ["unknown", "flex", "priority", "batch", "provisioned", "on_demand", "ON_DEMAND"]) {
        if (provider === "gemini" && serviceTier === "ON_DEMAND" || provider === "groq" && serviceTier === "on_demand") continue;
        expect(resolve(provider, model, { [model]: free }, { serviceTier }).rates).toBeNull();
      }
    }
  });

  it("keeps the raw tier on a bundled Gemini hit", () => {
    const resolve = createUsageTariffResolver(createCatalogPricingReader().getCatalogPricing);
    expect(resolve("gemini", "gemini-pro-latest", null, { serviceTier: "ON_DEMAND" }).pricing)
      .toMatchObject({ source: "snapshot", matched: true, serviceTier: "ON_DEMAND" });
  });
});
