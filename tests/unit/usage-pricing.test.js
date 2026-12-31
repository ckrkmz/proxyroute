import { describe, expect, it } from "vitest";
import { priceMeasuredUsage, priceUsageEntry, usageMeasurement, usagePricingBasis } from "@/lib/db/repos/usagePricing.js";

const exact = { source: "litellm", matched: true, tariffVersion: 1, validFrom: "2026-01-01T00:00:00.000Z", validTo: null };
const tokens = {
  prompt_tokens: 1_000, completion_tokens: 200, total_tokens: 1_200,
  cached_tokens: 150, cache_creation_input_tokens: 50, reasoning_tokens: 40,
};
const ordinaryRates = { input: 2, output: 10, cached: 0.2, cache_creation: 2.5 };
const price = (usage, rates = ordinaryRates) => priceMeasuredUsage(usage, { rates, pricing: exact });

describe("measured token pricing", () => {
  it("prices the 1,200 token fixture and counts reasoning within output", () => {
    expect(price(tokens)).toEqual({
      cost: 0.003755, costStatus: "priced", pricing: { ...exact, rates: ordinaryRates, promptTokens: 1_000 },
    });
    expect(price(tokens, { ...ordinaryRates, reasoning: 15 }).cost).toBe(0.003955);
  });

  it("counts one-hour writes within all writes and uses the selected context schedule", () => {
    const usage = { ...tokens, cache_creation_1h_input_tokens: 30 };
    const rates = { ...ordinaryRates, cache_creation_1h: 5, tiers: [{ above: 999, input: 3 }] };
    expect(price(usage, rates)).toMatchObject({ cost: 0.00463, costStatus: "priced", pricing: {
      rates: { ...ordinaryRates, input: 3, cache_creation_1h: 5 }, contextAbove: 999,
    } });
    expect(price(usage, ordinaryRates)).toMatchObject({ cost: 0, costStatus: "pending" });
    expect(price(tokens, { input: 2, output: 10 })).toMatchObject({ cost: 0, costStatus: "pending" });
  });

  it("distinguishes measured zero, a free schedule and invalid subsets", () => {
    expect(price({ prompt_tokens: 0, completion_tokens: 0 })).toMatchObject({ costStatus: "zero" });
    expect(price(tokens, { input: 0, output: 0, cached: 0, cache_creation: 0 })).toMatchObject({ costStatus: "free" });
    expect(price({ ...tokens, cache_creation_1h_input_tokens: 51 })).toMatchObject({ costStatus: "partial" });
    expect(price({ ...tokens, reasoning_tokens: 201 })).toMatchObject({ costStatus: "partial" });
    expect(price({ ...tokens, cached_tokens: 951 })).toMatchObject({ costStatus: "partial" });
    expect(price({ prompt_tokens: 0 })).toMatchObject({ costStatus: "partial" });
  });

  it("preserves measurement and settlement classification without estimating a recorded cost", () => {
    const tariff = { rates: ordinaryRates, pricing: exact };
    for (const usageKind of ["partial", "missing", "estimated", "unknown"]) {
      const entry = { provider: "codex", model: "request", resolvedModel: "actual", tokens, usageReported: false, usageKind };
      const measurement = usageMeasurement(entry);
      expect(measurement).toMatchObject({ usageKind, usageReported: false, requestedModel: "request", resolvedModel: "actual" });
      expect(priceUsageEntry(entry, measurement, tariff)).toMatchObject({ cost: 0, costStatus: usageKind, pricing: { apiEquivalent: true } });
    }
    const settled = { provider: "openai", model: "budget", tokens, settledCost: 0.75 };
    expect(priceUsageEntry(settled, usageMeasurement(settled), { pricing: { source: "user" } })).toMatchObject({
      cost: 0.75, costStatus: "priced", pricing: { source: "user", settled: true },
    });
  });
});

it("validates pricing identifiers structurally without applying report redaction", () => {
  const entry = { timestamp: exact.validFrom, model: "requested" };
  for (const id of ["claude-qa@20261111", "lab/m@preset", "lab/task-1", "@cf/lab/model", "a".repeat(256)]) {
    expect(usagePricingBasis(entry, { pricingModel: id }, entry.model)).toMatchObject({ model: id, valid: true });
    expect(usagePricingBasis(entry, { routedModel: id }, entry.model).routedModel).toBe(id);
  }
  for (const id of ["a".repeat(257), "lab/../m", "lab\\m", "C:/private/m", "~/private/m", "https://fixture/m", "model with space"]) {
    expect(usagePricingBasis(entry, { pricingModel: id }, entry.model)).toMatchObject({ model: null, valid: false });
    expect(usagePricingBasis(entry, { routedModel: id }, entry.model).routedModel).toBeUndefined();
  }
});
