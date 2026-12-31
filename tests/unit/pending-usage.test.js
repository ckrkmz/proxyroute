import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const time = day => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const provider = "openrouter";
const model = "lab/pending-fixture";
const tokens = { prompt_tokens: 1_000, completion_tokens: 200, cached_tokens: 150, cache_creation_input_tokens: 50, reasoning_tokens: 40 };
const rates = { input: 2, output: 10, cached: 0.2, cache_creation: 2.5 };
const dimensions = ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"];

let dir;
let usage;
let pricing;
let history;
let db;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "proxyroute-pending-"));
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("DATA_DIR", join(dir, "data"));
  vi.stubEnv("MODEL_CATALOG_SYNC", "off");
  vi.resetModules();
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  usage = await import("@/lib/db/repos/usageRepo.js");
  pricing = await import("@/lib/db/repos/pricingRepo.js");
  history = await import("@/lib/db/repos/tariffHistoryRepo.js");
});

afterEach(() => {
  usage?.statsEmitter.removeAllListeners("pricing:missing");
  db?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function record(requestId, overrides = {}) {
  return usage.saveRequestUsage({ requestId, timestamp: time(3), provider, model, tokens,
    usageKind: "reported", usageReported: true, connectionId: "fixture-connection", endpoint: "/v1/responses", ...overrides });
}

function snapshot(day = 4, effectiveFrom = time(2), overrides = {}) {
  return history.saveTariffSnapshot({
    source: "models.dev", checkedAt: time(day), syncedAt: time(day), effectiveFrom,
    providers: { [provider]: { [model]: rates } }, ...overrides,
  });
}

function historyRow(requestId) {
  const row = db.get("SELECT * FROM usageHistory WHERE requestId = ?", [requestId]);
  return { ...row, meta: JSON.parse(row.meta) };
}

function daily() {
  return JSON.parse(db.get("SELECT data FROM usageDaily ORDER BY dateKey LIMIT 1").data);
}

function dailyCounters(day) {
  return [day, ...dimensions.flatMap(dimension => Object.values(day[dimension]))];
}

it("stores traced measurement and notifies once per new pending row without event arguments", async () => {
  const notify = vi.fn();
  usage.statsEmitter.on("pricing:missing", notify);
  const { startInference } = await import("@/lib/observability/requestContext.js");
  await startInference(new Request("http://fixture.invalid/v1/responses"), async trace => {
    const overrides = { meta: { usageKind: "missing", dailyPendingCostCounted: false },
      model: "requested-fixture", resolvedModel: model, serviceTier: "flex" };
    await record("ignored", overrides);
    await record("ignored", overrides);
    expect(historyRow(trace.requestId)).toMatchObject({ model: "requested-fixture", cost: 0, meta: {
      resolvedModel: model, requestedModel: "requested-fixture", serviceTier: "flex",
      usageKind: "reported", usageReported: true, costStatus: "pending", dailyPendingCostCounted: true, attempts: 0,
    } });
  });
  expect(notify.mock.calls).toEqual([[]]);
});

it("applies exact historical price once under concurrent retry and leaves daily counts intact", async () => {
  await record("due", { endpoint: null, meta: { attempts: 3, fallbacks: 1 } });
  await record("due"); // The duplicate fills history's endpoint for existing readers.
  const before = daily();
  const lifetime = db.get("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").value;
  await snapshot();
  await snapshot(5, time(5), { providers: { [provider]: { [model]: { input: 7, output: 20 } } } });
  const applied = await history.findTariffAt("models.dev", provider, model, time(3));
  const reports = await Promise.all([usage.reconcilePendingUsage({ batchSize: 1 }), usage.reconcilePendingUsage()]);
  expect(reports.map(report => report.reconciled)).toEqual([1, 0]);
  expect(historyRow("due")).toMatchObject({ endpoint: "/v1/responses", cost: 0.003755, meta: {
    attempts: 3, fallbacks: 1, costStatus: "priced", usageKind: "reported",
    pricing: { rates, source: "models.dev", ref: `${provider}/${model}`, tariffVersion: applied.version,
      validFrom: time(2), validTo: time(5), promptTokens: 1000 },
  } });
  const after = daily();
  const settled = { cost: 0.003755, unknownCosts: 0, pendingCosts: 0 };
  expect(after).toEqual({ ...before, ...settled,
    ...Object.fromEntries(dimensions.map(dimension => [dimension,
      Object.fromEntries(Object.entries(before[dimension]).map(([key, bucket]) => [key, { ...bucket, ...settled }])),
    ])),
  });
  expect(db.get("SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'").value).toBe(lifetime);
});

it("resumes past unmatched rows and protects legacy zero, custom, settled and incomplete usage", async () => {
  await record("unmatched", { model: `${model}:free` });
  await record("dated");
  await record("old", { timestamp: time(1) });
  await record("partial", { usageKind: "partial" });
  await record("estimated", { usageKind: "estimated", usageReported: false });
  await record("zero", { tokens: { prompt_tokens: 0, completion_tokens: 0 } });
  await record("settled", { settledCost: 0.12, settledPricing: { source: "user" } });
  await record("custom-incomplete", { model: "custom-fixture", timestamp: new Date().toISOString() });
  await pricing.updatePricing({ [provider]: { "custom-fixture": { input: 2, output: 10 } } });
  await record("custom", { model: "custom-fixture", timestamp: new Date().toISOString() });
  db.run("INSERT INTO usageHistory(timestamp, provider, model, cost, meta, requestId) VALUES(?, ?, ?, 0, ?, 'legacy')",
    [time(3), provider, model, '{"usageReported":true}']);
  await snapshot();

  expect(await usage.reconcilePendingUsage({ batchSize: 1, maxBatches: 1 })).toMatchObject({ done: false, scanned: 1, reconciled: 0 });
  expect(await usage.reconcilePendingUsage({ batchSize: 1, maxBatches: 1 })).toMatchObject({ done: false, scanned: 1, reconciled: 1 });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ done: true, reconciled: 0 });
  for (const [id, status] of Object.entries({ unmatched: "pending", old: "pending", partial: "partial", estimated: "estimated", zero: "zero", custom: "unknown", "custom-incomplete": "pending" })) {
    expect(historyRow(id)).toMatchObject({ cost: 0, meta: { costStatus: status } });
  }
  expect(historyRow("legacy")).toMatchObject({ cost: 0, meta: { usageReported: true } });
  expect(historyRow("legacy").meta).not.toHaveProperty("costStatus");
  expect(historyRow("settled")).toMatchObject({ cost: 0.12, meta: { costStatus: "priced", pricing: { settled: true } } });
});

it("rolls back paid, free and zero settlement if the daily write fails and can retry once", async () => {
  const fixtures = [
    ["priced", rates, tokens, 0.003755],
    ["free", { input: 0, output: 0 }, { prompt_tokens: 3, completion_tokens: 2 }, 0],
    ["zero", { input: 0, output: 2 }, { prompt_tokens: 3, completion_tokens: 0 }, 0],
  ];
  const tariffs = {};
  for (const [costStatus, historicalRates, measured] of fixtures) {
    const resolvedModel = `lab/coverage-${costStatus}`;
    await record(costStatus, { resolvedModel, tokens: measured });
    tariffs[resolvedModel] = historicalRates;
  }
  await snapshot(4, time(2), { providers: { [provider]: tariffs } });
  const before = daily();
  for (const counter of dailyCounters(before)) expect(counter).toMatchObject({ unknownCosts: 3, pendingCosts: 3 });
  db.exec(`CREATE TRIGGER fail_usage_daily BEFORE UPDATE ON usageDaily
    BEGIN SELECT RAISE(ABORT, 'fixture daily update failure'); END`);
  await expect(usage.reconcilePendingUsage()).rejects.toThrow("fixture daily update failure");
  for (const [id] of fixtures) {
    expect(historyRow(id)).toMatchObject({ cost: 0, meta: { costStatus: "pending", dailyPendingCostCounted: true } });
  }
  expect(daily()).toEqual(before);
  db.exec("DROP TRIGGER fail_usage_daily");
  db.exec(`CREATE TRIGGER ignore_usage_daily BEFORE UPDATE ON usageDaily BEGIN SELECT RAISE(IGNORE); END`);
  await expect(usage.reconcilePendingUsage()).rejects.toThrow("Could not update pending usage daily totals");
  for (const [id] of fixtures) expect(historyRow(id).meta.costStatus).toBe("pending");
  expect(daily()).toEqual(before);
  db.exec("DROP TRIGGER ignore_usage_daily");
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 3, costDelta: 0.003755 });
  for (const [costStatus, , , cost] of fixtures) {
    expect(historyRow(costStatus)).toMatchObject({ cost, meta: { costStatus, dailyPendingCostCounted: false } });
  }
  const settled = daily();
  for (const counter of dailyCounters(settled)) {
    expect(counter).toMatchObject({ requests: 3, cost: 0.003755, unknownCosts: 0, pendingCosts: 0 });
  }
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  expect(daily()).toEqual(settled);
});

it("does not decrement new daily coverage when settling a legacy pending row in the same buckets", async () => {
  const newModel = "lab/pending-unmatched-coverage";
  await record("legacy");
  const oldDay = daily();
  for (const counter of dailyCounters(oldDay)) {
    delete counter.unknownCosts;
    delete counter.pendingCosts;
  }
  db.run("UPDATE usageDaily SET data = ?", [JSON.stringify(oldDay)]);
  db.run("UPDATE usageHistory SET meta = json_remove(meta, '$.dailyPendingCostCounted') WHERE requestId = 'legacy'");
  await record("new", { resolvedModel: newModel });
  await snapshot();
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1, costDelta: 0.003755 });
  expect(historyRow("legacy").meta.costStatus).toBe("priced");
  expect(historyRow("new").meta.costStatus).toBe("pending");
  for (const counter of dailyCounters(daily())) {
    expect(counter).toMatchObject({ requests: 2, cost: 0.003755, unknownCosts: 1, pendingCosts: 1, costCoverageIncomplete: true });
  }
  await snapshot(5, time(2), { providers: { [provider]: { [model]: rates, [newModel]: rates } } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1, costDelta: 0.003755 });
  for (const counter of dailyCounters(daily())) {
    expect(counter).toMatchObject({ requests: 2, cost: 0.00751, unknownCosts: 0, pendingCosts: 0, costCoverageIncomplete: true });
  }
});

it("reads finalization after a competing SQLite writer commits", async () => {
  await record("competing");
  await snapshot();
  const worker = new Worker(`
    const { DatabaseSync } = require('node:sqlite');
    const { parentPort, workerData } = require('node:worker_threads');
    const db = new DatabaseSync(workerData);
    db.exec('BEGIN IMMEDIATE');
    db.prepare("UPDATE usageHistory SET meta = json_set(meta, '$.costStatus', 'free') WHERE requestId = 'competing'").run();
    parentPort.once('message', () => {
      db.exec('COMMIT');
      db.close();
      parentPort.close();
    });
    parentPort.postMessage('locked');
  `, { eval: true, workerData: join(dir, "data/db/data.sqlite") });
  try {
    await once(worker, "message");
    const ended = once(worker, "exit");
    worker.postMessage("commit");
    expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
    await expect(ended).resolves.toEqual([0]);
    expect(historyRow("competing")).toMatchObject({ cost: 0, meta: { costStatus: "free" } });
  } finally {
    await worker.terminate();
  }
});

it("prefers the upstream identity and service/context rate at usage time", async () => {
  const actual = "gpt-pending-actual";
  const higher = { ...rates, input: 3 };
  await snapshot(4, time(2), { source: "litellm", providers: { openai: {
    [actual]: { ...rates, serviceTiers: { priority: { ...rates, tiers: [{ above: 999, input: 3 }] } } },
  } } });
  await snapshot(4, time(2), { providers: { openai: {
    [actual]: { ...rates, serviceTiers: { priority: { ...rates, input: 9 } } },
  } } });
  await record("subscription", { provider: "codex", model: "gpt-pending-requested", resolvedModel: actual, serviceTier: "priority" });
  expect(historyRow("subscription")).toMatchObject({ model: "gpt-pending-requested", cost: 0.004555, meta: {
    resolvedModel: actual, serviceTier: "priority", costStatus: "priced", pricing: {
      apiEquivalent: true, serviceTier: "priority", source: "litellm", rates: higher, contextAbove: 999,
      ref: `openai/${actual}`,
    },
  } });
});

it("prefers an exact gateway variant across sources and leaves ambiguous shorthand pending", async () => {
  await record("variant", { model: "unlisted/free-variant:free" });
  await record("ambiguous", { model: "pending-fixture" });
  await snapshot(4, time(2), { providers: { [provider]: {
    [model]: rates, "unlisted/free-variant": rates,
  } } });
  await snapshot(4, time(2), { source: "litellm", providers: { [provider]: {
    "other/pending-fixture": rates, "unlisted/free-variant:free": { input: 0, output: 0, cached: 0, cache_creation: 0 },
  } } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1 });
  expect(historyRow("variant")).toMatchObject({ cost: 0, meta: { costStatus: "free", pricing: { source: "litellm" } } });
  expect(historyRow("ambiguous")).toMatchObject({ cost: 0, meta: { costStatus: "pending" } });
});

it("exposes counts and today's estimate without applying a later tariff to older usage", async () => {
  await record("older", { timestamp: time(1) });
  await record("eligible");
  db.run("INSERT INTO usageHistory(timestamp, provider, model, cost, meta) VALUES(?, ?, ?, 0, 'malformed')",
    [time(1), provider, model]);
  await snapshot();
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1 });
  expect(await usage.getPendingUsageModels()).toEqual({ totalModels: 1, totalGroups: 1, totalRequests: 1, models: [
    { provider, model, serviceTier: null, pendingRequests: 1, firstUsageAt: time(1), lastUsageAt: time(1) },
  ] });
  expect(await usage.getPendingUsageEstimate(provider, model)).toMatchObject({ estimatedRequests: 1, estimatedCost: 0.003755, hasMore: false });
  expect(historyRow("older")).toMatchObject({ cost: 0, meta: { costStatus: "pending" } });
  await pricing.updatePricing({ [provider]: { [model]: { ...rates, input: 9 } } });
  expect(await pricing.getPricingTariffs(provider, model)).toMatchObject({
    applied: { rates: { input: 9 }, pricing: { source: "user" } },
    underlying: { rates, pricing: { source: "models.dev" } },
  });
});

it("skips malformed daily counters without starving the next date", async () => {
  await record("broken-cost");
  await record("broken-coverage", { timestamp: time(4) });
  await record("healthy", { timestamp: time(5) });
  await snapshot(6);
  db.run("UPDATE usageDaily SET data=json_set(data, '$.cost', 'bad') WHERE dateKey=(SELECT min(dateKey) FROM usageDaily)");
  db.run(`UPDATE usageDaily SET data=json_set(data, '$.byProvider.openrouter.pendingCosts', 0)
    WHERE dateKey=(SELECT dateKey FROM usageDaily ORDER BY dateKey LIMIT 1 OFFSET 1)`);
  expect(await usage.reconcilePendingUsage()).toMatchObject({ skippedDaily: 2, reconciled: 1 });
  expect(historyRow("broken-cost").meta.costStatus).toBe("pending");
  expect(historyRow("broken-coverage").meta.costStatus).toBe("pending");
  expect(daily()).toMatchObject({ cost: "bad", unknownCosts: 1, pendingCosts: 1 });
  const { data } = db.get("SELECT data FROM usageDaily ORDER BY dateKey LIMIT 1 OFFSET 1");
  expect(JSON.parse(data)).toMatchObject({ cost: 0, unknownCosts: 1, pendingCosts: 1,
    byProvider: { [provider]: { cost: 0, unknownCosts: 1, pendingCosts: 0 } } });
  expect(historyRow("healthy").cost).toBe(0.003755);
  expect(await usage.reconcilePendingUsage()).toMatchObject({ skippedDaily: 2, reconciled: 0 });
});

it("prices the routed product and request start independently of the reported identity and finish", async () => {
  const start = "2026-01-03T11:59:00.000Z";
  const change = "2026-01-03T12:00:00.000Z";
  const finish = "2026-01-03T12:01:00.000Z";
  const usageTokens = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 0, cache_creation_input_tokens: 0 };
  const openaiModel = "gpt-qa-5";
  const dated = "gpt-qa-5-2026-04-23";
  const free = "vendor/m:free";

  await snapshot(3, time(2), { providers: { openrouter: {
    [free]: { input: 0, output: 0 }, "vendor/m": { input: 5, output: 5 },
  }, openai: {
    [openaiModel]: { input: 1, output: 2 }, [dated]: { input: 100, output: 100 },
    "qa-timing": { input: 1, output: 1 },
  } } });
  await history.saveTariffSnapshot({
    source: "models.dev", checkedAt: change, syncedAt: change, effectiveFrom: change,
    providers: { openrouter: {
      [free]: { input: 0, output: 0 }, "vendor/m": { input: 5, output: 5 },
    }, openai: {
      [openaiModel]: { input: 1, output: 2 }, [dated]: { input: 100, output: 100 },
      "qa-timing": { input: 9, output: 9 },
    } },
  });

  await record("routed-free", { model: "fixture-request", resolvedModel: "vendor/m", pricingModel: free, tokens: usageTokens });
  await record("routed-standard", { provider: "openai", model: "fixture-request", resolvedModel: dated,
    pricingModel: openaiModel, tokens: usageTokens });
  await record("started-before-change", { provider: "openai", model: "qa-timing", pricingAt: start,
    timestamp: finish, tokens: usageTokens });
  expect(historyRow("routed-free")).toMatchObject({ model: "fixture-request", cost: 0, meta: {
    requestedModel: "fixture-request", resolvedModel: "vendor/m", pricingModel: free, costStatus: "free",
  } });
  expect(historyRow("routed-standard").cost).toBe(0.00012);
  expect(historyRow("started-before-change")).toMatchObject({ timestamp: finish, cost: 0.00011,
    meta: { pricingAt: start, pricing: { rates: { input: 1, output: 1 } } } });
});

it("keeps custom add, edit and deletion effective at their recorded times", async () => {
  const id = "qa-custom";
  const at = hour => `2026-01-03T${hour}:00:00.000Z`;
  const usageTokens = { prompt_tokens: 100, completion_tokens: 10 };
  await snapshot(3, time(2), { providers: { openai: { [id]: { input: 1, output: 2 } } } });
  try {
    vi.setSystemTime(new Date(at("10")));
    await pricing.updatePricing({ openai: { [id]: { input: 7, output: 7 } } });
    vi.setSystemTime(new Date(at("12")));
    await pricing.updatePricing({ openai: { [id]: { input: 9, output: 9 } } });
    vi.setSystemTime(new Date(at("14")));
    await pricing.resetPricing("openai", id);
    await pricing.updatePricing({ openai: { [id]: { input: 11, output: 11 } } });
    vi.setSystemTime(new Date(at("16")));
    await pricing.resetAllPricing();
    for (const [hour, cost] of [["09", 0.00012], ["11", 0.00077], ["13", 0.00099], ["15", 0.00121], ["16", 0.00012]]) {
      await record(hour, { provider: "openai", model: "requested", resolvedModel: "upstream-name", pricingModel: id,
        pricingAt: at(hour), timestamp: at("17"), tokens: usageTokens });
      expect(historyRow(hour).cost).toBe(cost);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("does not substitute another product or finish time for invalid internal evidence", async () => {
  await snapshot(3);
  for (const [requestId, supplied, field] of [
    ["bad-product", { pricingModel: "invalid model" }, "pricingModel"],
    ["private-product", { pricingModel: "~/private/catalog.json" }, "pricingModel"],
    ["bad-start", { pricingAt: "2026-01-03T00:00:00Z" }, "pricingAt"],
    ["future-start", { pricingAt: time(4) }, "pricingAt"],
  ]) {
    await record(requestId, { ...supplied, meta: { pricingModel: model, pricingAt: time(3) } });
    expect(historyRow(requestId)).toMatchObject({ cost: 0, meta: { costStatus: "unknown", [field]: null } });
  }
  expect((await usage.getPendingUsageModels()).totalRequests).toBe(0);
});

it("groups and estimates the routed pending product, then settles only when a version covers its start", async () => {
  const pricedTokens = { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 0, cache_creation_input_tokens: 0 };
  const pricingModel = "vendor/waiting:free";
  const reportedModel = "vendor/waiting";
  const pricingAt = "2026-01-02T23:59:59.999Z";
  const timestamp = "2026-01-03T00:01:00.000Z";
  await record("routed-pending", { pricingModel, resolvedModel: reportedModel, pricingAt, timestamp,
    tokens: pricedTokens });
  await record("routed-covered", { pricingModel, resolvedModel: reportedModel, pricingAt: time(3), timestamp,
    tokens: pricedTokens });
  await snapshot(4, time(3), { providers: { [provider]: {
    [pricingModel]: { input: 0, output: 0 }, [reportedModel]: { input: 5, output: 5 },
  } } });
  expect(await usage.getPendingUsageModels()).toMatchObject({ models: [
    { model: pricingModel, firstUsageAt: pricingAt, lastUsageAt: time(3), pendingRequests: 2 },
  ] });
  const before = historyRow("routed-pending");
  const { getLocalDateKey } = await import("@/lib/db/helpers/usageDaily.js");
  expect(before.meta.dailyDateKey).toBe(getLocalDateKey(timestamp));
  expect(await usage.getPendingUsageEstimate(provider, pricingModel)).toMatchObject({ estimatedRequests: 2, estimatedCost: 0 });
  expect(historyRow("routed-pending")).toEqual(before);
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1 });
  expect(historyRow("routed-pending")).toEqual(before);
  expect(historyRow("routed-covered")).toMatchObject({ timestamp, cost: 0, meta: {
    pricingModel, resolvedModel: reportedModel, pricingAt: time(3), costStatus: "free",
  } });
});

it("prices the selected and routed model in custom-then-source order at request start", async () => {
  const base = "gpt-qa-5";
  const selected = base + "(high)";
  const dated = base + "-2026-04-23";
  const free = "vendor/m:free";
  const alias = "gemini-4-carbon";
  const tokens = { prompt_tokens: 100, completion_tokens: 10 };
  await snapshot(3, time(2), { providers: {
    openai: { [base]: { input: 1, output: 2 }, [dated]: { input: 100, output: 100 } },
    openrouter: { [free]: { input: 0, output: 0 }, "vendor/m": { input: 5, output: 5 } },
    google: { [alias]: { input: 4, output: 20 }, "gemini-carbon": { input: 9, output: 9 } },
  } });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(time(3)));
  try {
    const request = { provider: "openai", model: selected, pricingModel: selected, routedModel: base, pricingAt: time(3), tokens };
    await record("base", request);
    await record("dated-reply", { ...request, resolvedModel: dated });
    await record("free-suffix", { provider, model: free + "(high)", pricingModel: free + "(high)",
      routedModel: free, resolvedModel: "vendor/m", pricingAt: time(3), tokens });
    await record("alias", { provider: "ag", model: alias, pricingModel: alias, routedModel: "gemini-carbon", tokens });
    await record("missing-route", { ...request, resolvedModel: dated, routedModel: "invalid route",
      meta: { routedModel: base } });
    await record("invalid-primary", { ...request, pricingModel: null });
    await record("unknown-tier", { ...request, serviceTier: "unknown-tier" });
    await pricing.updatePricing({ openai: { [base]: { input: 7, output: 7 } } });
    await record("custom-base", request);
    expect(await pricing.getPricingTariffs("openai", "C:/invalid", { routedModel: base })).toMatchObject({
      applied: { rates: null }, underlying: { rates: null },
    });
    expect(await pricing.getPricingTariffs("openai", selected, { routedModel: base })).toMatchObject({
      applied: { rates: { input: 7, output: 7 }, pricing: { source: "user" } },
      underlying: { rates: { input: 1, output: 2 }, pricing: { source: "models.dev" } },
    });
    await pricing.updatePricing({ openai: { [selected]: { input: 3, output: 3 } } });
    await record("custom-selected", request);
    await pricing.updatePricing({ ag: { "gemini-carbon": { input: 7, output: 7 } } });
    await record("alias-routed-custom", { provider: "ag", model: alias, pricingModel: alias, routedModel: "gemini-carbon", tokens });
    expect(historyRow("base")).toMatchObject({ cost: 0.00012, meta: { pricingModel: selected, routedModel: base } });
    expect(historyRow("dated-reply")).toMatchObject({ cost: 0.00012, meta: { resolvedModel: dated } });
    expect(historyRow("free-suffix")).toMatchObject({ cost: 0, meta: { costStatus: "free", routedModel: free } });
    expect(historyRow("alias")).toMatchObject({ cost: 0.0006, meta: { pricing: { rates: { input: 4, output: 20 } } } });
    expect(historyRow("alias-routed-custom")).toMatchObject({ cost: 0.00077, meta: { pricing: { source: "user" } } });
    expect(historyRow("missing-route").meta).toMatchObject({ costStatus: "pending" });
    expect(historyRow("missing-route").meta).not.toHaveProperty("routedModel");
    expect(historyRow("invalid-primary").meta).toMatchObject({ costStatus: "unknown" });
    expect(historyRow("unknown-tier").meta).toMatchObject({ costStatus: "pending" });
    expect(historyRow("custom-base").cost).toBe(0.00077);
    expect(historyRow("custom-selected").cost).toBe(0.00033);
  } finally {
    vi.useRealTimers();
  }
});

it("estimates each pending row's routed identity and settles only a tariff covering request start", async () => {
  const selected = "vendor/waiting(high)";
  const eligible = "vendor/eligible";
  const later = "vendor/later";
  const tokens = { prompt_tokens: 100, completion_tokens: 10 };
  for (const routedModel of [eligible, later]) {
    await record(routedModel, { model: selected, pricingModel: selected, routedModel, pricingAt: time(2), tokens });
    expect(historyRow(routedModel).meta.costStatus).toBe("pending");
  }
  await snapshot(3, time(2), { providers: { [provider]: { [eligible]: { input: 1, output: 2 } } } });
  await snapshot(4, time(3), { providers: { [provider]: {
    [eligible]: { input: 1, output: 2 }, [later]: { input: 7, output: 7 },
  } } });
  const estimate = await usage.getPendingUsageEstimate(provider, selected);
  expect(estimate.estimatedRequests).toBe(2);
  expect(estimate.estimatedCost).toBeCloseTo(0.00089, 12);
  expect(daily()).toMatchObject({ cost: 0, pendingCosts: 2 });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1, costDelta: 0.00012 });
  expect(historyRow(later).meta.costStatus).toBe("pending");
  expect(historyRow(eligible).meta.pricing.ref).toBe(`${provider}/${eligible}`);
  expect(daily()).toMatchObject({ cost: 0.00012, pendingCosts: 1 });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
});

it("keeps automatic legacy free settlement separate from the stricter CLI cache and version checks", async () => {
  const counts = { prompt_tokens: 100, completion_tokens: 10 };
  await record("legacy-free", { tokens: { ...counts, cached_tokens: 0, cache_creation_input_tokens: 0 } });
  await record("legacy-no-cache-fields", { model: "lab/legacy-no-cache", tokens: counts });
  expect(daily()).toMatchObject({ pendingCosts: 2, unknownCosts: 2 });
  db.run("INSERT OR REPLACE INTO kv VALUES ('pricing', ?, ?)", [provider, JSON.stringify({
    [model]: { input: 0, output: 0, updatedAt: time(2) },
    "lab/legacy-no-cache": { input: 7, output: 7, updatedAt: time(2) },
  })]);
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 2, costDelta: 0.00077 });
  expect(historyRow("legacy-free")).toMatchObject({ cost: 0, meta: { costStatus: "free" } });
  expect(historyRow("legacy-no-cache-fields")).toMatchObject({ cost: 0.00077, meta: { costStatus: "priced" } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0, costDelta: 0 });
  expect(daily()).toMatchObject({ pendingCosts: 0, unknownCosts: 0, cost: 0.00077 });
});

it("settles dated legacy custom prices and keeps report redaction separate from private pricing evidence", async () => {
  const ids = ["claude-sk-fixture-redaction@20261111", "lab/sk-fixture-redaction@preset", "lab/sk-fixture-redaction-1"];
  const tokenCounts = { prompt_tokens: 100, completion_tokens: 10 };
  const start = time(3);
  for (const [index, id] of ids.entries()) {
    await record(`pending-${index}`, { model: id, pricingModel: id, pricingAt: start, tokens: tokenCounts });
    expect(historyRow(`pending-${index}`).meta.costStatus).toBe("pending");
  }
  const set = models => db.run("INSERT OR REPLACE INTO kv VALUES ('pricing', ?, ?)", [provider, JSON.stringify(models)]);
  set(Object.fromEntries(ids.map(id => [id, { input: 7, output: 7, updatedAt: start }])));
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 3, costDelta: expect.closeTo(0.00231, 12) });

  set(Object.fromEntries(ids.map(id => [id, { input: 3, output: 3 }])));
  for (const [index, id] of ids.entries()) {
    const requestId = `initial-${index}`;
    await record(requestId, { model: "request", pricingModel: "lab/selected", routedModel: id, pricingAt: start, tokens: tokenCounts });
    expect(historyRow(requestId)).toMatchObject({ cost: 0.00033, meta: { pricing: { ref: `${provider}/${id}` } } });
    const [display] = await usage.getUsageHistory({ requestId });
    expect(display.meta).toMatchObject({ routedModel: null, pricing: { ref: null } });
    expect(await pricing.getPricingTariffs(provider, id)).toMatchObject({ applied: { rates: { input: 3, output: 3 } } });
  }
  const { createUsageReports } = await import("@/lib/db/repos/usageAnalyticsRepo.js");
  const { usageExport } = await import("@/lib/usage/export.js");
  const { parseUsageRange } = await import("@/lib/usage/range.js");
  const reports = createUsageReports(db);
  const all = parseUsageRange(new URLSearchParams("period=all"));
  const outputs = [JSON.stringify(reports.analytics(all)), await usageExport(reports, all, "json").text(),
    await usageExport(reports, all, "csv").text()];
  for (const output of outputs) for (const id of ids) expect(output).not.toContain(id);
});

it("reconciles captured absence only from explicit source dates, including both sides of a linked alias", async () => {
  const custom = "lab/late-custom-r16";
  const observed = "lab/late-observed-r16";
  const explicit = "lab/late-explicit-r16";
  const alias = "lab/late-alias-r16";
  const target = "lab/late-target-r16";
  for (const id of [custom, observed, explicit, alias]) {
    await record(id, { model: id, tokens: { prompt_tokens: 100, completion_tokens: 10 },
      timestamp: "2026-01-02T23:59:59.750Z",
      tariffEvidence: { provider, model: id, pricingModel: id, pricingAt: time(3), tariffProofRevision: 0 },
    });
    expect(historyRow(id).meta).toMatchObject({ costStatus: "pending", pricingAt: time(3), tariffBasis: "request-v1" });
  }
  const newRates = { input: 4, output: 4 };
  db.run("INSERT INTO kv VALUES ('pricing', ?, ?)", [
    provider, JSON.stringify({ [custom]: { ...newRates, updatedAt: time(2) } }),
  ]);
  await snapshot(3, undefined, { effectiveFrom: undefined, providers: { [provider]: {
    [observed]: newRates,
    [explicit]: { ...newRates, effectiveFrom: time(2) },
    [alias]: { ...newRates, aliasOf: target, effectiveFrom: time(3) },
    [target]: newRates,
  } } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1, costDelta: 0.00044 });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  for (const id of [custom, observed, alias]) expect(historyRow(id).meta.costStatus).toBe("pending");
  expect(historyRow(explicit)).toMatchObject({ cost: 0.00044, meta: { costStatus: "priced" } });

  await snapshot(4, undefined, { effectiveFrom: undefined, providers: { [provider]: {
    [observed]: newRates, [explicit]: newRates, [alias]: { ...newRates, aliasOf: target },
    [target]: { ...newRates, effectiveFrom: time(3) },
  } } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 1, costDelta: 0.00044 });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  expect(historyRow(alias)).toMatchObject({ cost: 0.00044, meta: { costStatus: "priced", pricing: { ref: provider + "/" + target } } });
  expect(daily()).toMatchObject({ requests: 4, cost: 0.00088, pendingCosts: 2 });
});

it("does not settle ambiguous legacy deletions or undated edits through a source tariff", async () => {
  const removed = "lab/legacy-removed";
  const undated = "lab/legacy-undated";
  const usageTokens = { prompt_tokens: 100, completion_tokens: 10 };
  for (const id of [removed, undated]) {
    await record(id, { model: id, pricingModel: id, pricingAt: time(3), tokens: usageTokens });
    db.run("INSERT INTO kv VALUES ('pricingHistory', ?, ?)", [
      JSON.stringify([provider, id]), JSON.stringify([{ at: time(2), rates: { input: 7, output: 7 } }]),
    ]);
  }
  db.run("INSERT INTO kv VALUES ('pricing', ?, ?)", [provider, JSON.stringify({ [undated]: { input: 3, output: 3 } })]);
  await snapshot(4, time(2), { providers: { [provider]: {
    [removed]: { input: 1, output: 1 }, [undated]: { input: 1, output: 1 },
  } } });
  expect(await usage.reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  await record("new-with-source", { model: removed, timestamp: time(4), tokens: usageTokens });
  await record("new-with-custom", { model: undated, timestamp: time(4), tokens: usageTokens });
  expect(historyRow("new-with-source").cost).toBe(0.00011);
  expect(historyRow("new-with-custom").cost).toBe(0.00033);
});
