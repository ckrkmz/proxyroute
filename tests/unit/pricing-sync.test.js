import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const PRICING_STATE = Symbol.for("proxyroute.modelCatalogSync");
const START = "2026-12-30T00:00:00.000Z";
const MINUTE = 60_000;
const FIXTURE = "gpt-pricing-fixture";
const LATER = "gpt-pricing-later";
const RETAINED = "gpt-pricing-retained";
const modelRates = (input = 2) => ({ input, output: 5, cache_read: 0.1 });
const modelsDev = (rows = { [FIXTURE]: modelRates() }) => ({
  openai: { models: Object.fromEntries(Object.entries(rows).map(([id, cost]) => [
    id, { cost, modalities: { input: ["text", "image"] }, release_date: "2020-01-01" },
  ])) },
});
const liteRows = rows => Object.fromEntries(Object.entries(rows).map(([id, input]) => [
  id, {
    mode: "chat", litellm_provider: "openai",
    input_cost_per_token: input / 1e6, output_cost_per_token: 5 / 1e6, cache_read_input_token_cost: 0.1 / 1e6,
  },
]));
const liteLLM = (input = 3) => liteRows({ [FIXTURE]: input });
const json = (body, etag) => Response.json(body, { headers: { etag } });
const unchanged = () => new Response(null, { status: 304 });

let dir, fetchMock, getResponse, sync, stats, tariffs, files, capabilityFile, usage, shutdownHooks;

function scheduleFixture(url) {
  return url === "https://models.dev/api.json" ? json(modelsDev(), '"dev"') : json(liteLLM(), '"lite"');
}

function read(file) {
  return JSON.parse(readFileSync(file, "utf8"));
}

async function boot() {
  const current = globalThis[PRICING_STATE];
  if (current) {
    expect(current.batch).toBeFalsy();
    clearTimeout(current.timer);
    clearTimeout(current.reconcileTimer);
    stats.removeListener("pricing:missing", sync.requestPricingRefresh);
    delete globalThis[PRICING_STATE];
    globalThis._dbAdapter?.instance?.close();
    delete globalThis._dbAdapter;
  }
  vi.resetModules();
  usage = await import("@/lib/db/repos/usageRepo.js");
  stats = usage.statsEmitter;
  sync = await import("@/lib/modelCatalog/sync.js");
  tariffs = await import("@/lib/db/repos/tariffHistoryRepo.js");
  files = await import("open-sse/providers/catalogPricingFile.js");
}

beforeEach(async () => {
  shutdownHooks = new Map(["beforeExit", "SIGINT", "SIGTERM"].map(event => [event, process.listeners(event)]));
  dir = mkdtempSync(join(tmpdir(), "proxyroute-pricing-sync-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("MODEL_CATALOG_SYNC", "");
  vi.useFakeTimers();
  vi.setSystemTime(new Date(START));
  getResponse = scheduleFixture;
  fetchMock = vi.fn(async (url, options) => getResponse(url, options));
  vi.stubGlobal("fetch", fetchMock);
  capabilityFile = join(dir, "model-catalog.json");
  await boot();
});

afterEach(() => {
  stats?.removeAllListeners("pricing:missing");
  delete globalThis[PRICING_STATE];
  delete globalThis.__proxyRouteHandoff;
  globalThis._dbAdapter?.instance?.close();
  delete globalThis._dbAdapter;
  for (const [event, existing] of shutdownHooks) {
    for (const listener of process.listeners(event)) {
      if (!existing.includes(listener)) process.removeListener(event, listener);
    }
  }
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("independent pricing sources", () => {
  it("publishes validated v2 files, versions and safe conflicts, then verifies with a 304", async () => {
    expect((await sync.syncModelCatalog()).status).toBe("updated");
    expect(read(files.PRICING_FILE)).toMatchObject({
      v: 2, etag: '"dev"', providers: { openai: { [FIXTURE]: { input: 2, version: expect.any(String), validFrom: START } } },
    });
    expect(read(files.LITELLM_PRICING_FILE)).toMatchObject({
      v: 2, etag: '"lite"', providers: { openai: { [FIXTURE]: { input: 3, version: expect.any(String) } } },
    });
    expect(read(capabilityFile).models["openai:" + FIXTURE]).toEqual({ vision: true });
    expect(files.getCatalogPricing("codex", FIXTURE)).toMatchObject({ source: "litellm", rates: { input: 3 } });
    expect(await tariffs.findTariffAt("models.dev", "openai", FIXTURE, "2020-01-01")).toBeNull();
    expect(sync.getSyncState().conflicts).toEqual({
      count: 1, details: [{
        provider: "openai", model: FIXTURE, fields: ["input"],
        values: { input: { litellm: 3, "models.dev": 2 } },
      }],
    });
    const old = read(files.LITELLM_PRICING_FILE);
    unlinkSync(files.LITELLM_PRICING_FILE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = unchanged;
    expect((await sync.syncModelCatalog()).status).toBe("unchanged");
    expect(read(files.LITELLM_PRICING_FILE)).toEqual(old);
    expect(Object.fromEntries(fetchMock.mock.calls.slice(2).map(([url, options]) => [new URL(url).hostname, options.headers["if-none-match"]])))
      .toEqual({ "models.dev": '"dev"', "raw.githubusercontent.com": '"lite"' });
    expect(sync.getSyncState().sources.litellm).toMatchObject({
      lastVerifiedAt: new Date().toISOString(), lastChangedAt: START, warning: null,
    });
    vi.setSystemTime(new Date("2026-12-31T00:02:00.000Z"));
    expect(sync.getSyncState().sources.litellm.warning).toBe("not-verified-24h");
  });

  it("rebuilds old capability files without reusing their ETag or forcing a LiteLLM download", async () => {
    await sync.syncModelCatalog();
    writeFileSync(capabilityFile, JSON.stringify({ v: 1, etag: '"dev"', models: {}, providers: {} }));
    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = url => url.includes("models.dev") ? json(modelsDev(), '"new-dev"') : unchanged();
    await sync.syncModelCatalog();
    expect(fetchMock.mock.calls.slice(2).map(([, options]) => options.headers["if-none-match"]))
      .toEqual([undefined, '"lite"']);
    expect(read(capabilityFile)).toMatchObject({ v: 2, etag: '"new-dev"', models: { ["openai:" + FIXTURE]: { vision: true } } });
  });

  it("recovers effective versions from SQLite before attempting the upstreams on an offline restart", async () => {
    await sync.syncModelCatalog();
    const before = files.getCatalogPricing("openai", FIXTURE);
    writeFileSync(files.LITELLM_PRICING_FILE, "{broken");
    unlinkSync(files.PRICING_FILE);
    fetchMock.mockClear();
    getResponse = () => { throw new Error("private-upstream-diagnostic"); };
    await boot();
    await sync.startModelCatalogSync();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(files.getCatalogPricing("openai", FIXTURE)).toEqual(before);
    expect(read(files.PRICING_FILE).providers.openai[FIXTURE].validFrom).toBe(START);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(files.getCatalogPricing("openai", FIXTURE)).toEqual(before);
    expect(JSON.stringify(sync.getSyncState())).not.toContain("private-upstream-diagnostic");
    expect(sync.getSyncState().sources.litellm.lastError).toBe("network");
  });

  it("switches to the effective SQLite version on a 304 after its date, never before", async () => {
    await sync.syncModelCatalog();
    const oldVersion = files.getCatalogPricing("openai", FIXTURE).version;
    await vi.advanceTimersByTimeAsync(MINUTE);
    const now = new Date().toISOString();
    const effectiveFrom = new Date(Date.now() + MINUTE).toISOString();
    await tariffs.saveTariffSnapshot({
      source: "litellm", checkedAt: now, syncedAt: now, etag: '"future"', contentHash: "dated",
      effectiveFrom, providers: { openai: { [FIXTURE]: { input: 8, output: 12 } } },
    });
    await boot();
    getResponse = unchanged;
    await sync.startModelCatalogSync();
    expect(files.getCatalogPricing("openai", FIXTURE)).toMatchObject({
      version: oldVersion, validTo: effectiveFrom, rates: { input: 3 },
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    const current = files.getCatalogPricing("openai", FIXTURE);
    expect(current).toMatchObject({ validFrom: effectiveFrom, rates: { input: 8 } });
    expect(current.version).not.toBe(oldVersion);
    expect(sync.getSyncState().sources.litellm.status).toBe("not-modified");
  });

  it("revalidates an existing v2 file with 304 when history has no matching snapshot", async () => {
    writeFileSync(files.LITELLM_PRICING_FILE, JSON.stringify({
      v: 2, source: "litellm", etag: '"local"', syncedAt: "2026-12-29T00:00:00.000Z",
      providers: { openai: { [FIXTURE]: { input: 3, output: 5, version: "99", validFrom: "2026-12-29" } } },
    }));
    getResponse = url => url.includes("models.dev") ? json(modelsDev(), '"dev"') : unchanged();
    await sync.startModelCatalogSync();
    expect(files.getCatalogPricing("openai", FIXTURE)?.rates.input).toBe(3);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const snapshot = await tariffs.getCurrentTariffSnapshot("litellm", { includeVersions: true });
    expect(snapshot.providers.openai[FIXTURE]).toMatchObject({
      input: 3, output: 5, validFrom: new Date().toISOString(),
    });
    expect(snapshot.providers.openai[FIXTURE].version).not.toBe("99");
    expect(await tariffs.getCurrentTariffSnapshot("litellm")).toMatchObject({
      providers: { openai: { [FIXTURE]: { input: 3, output: 5 } } },
    });
    expect(await tariffs.findTariffAt("litellm", "openai", FIXTURE, START)).toBeNull();
  });

  it("preserves the custom price when the sources publish different rates", async () => {
    const { getUsageTariff, updatePricing } = await import("@/lib/db/repos/pricingRepo.js");
    await updatePricing({ openai: { [FIXTURE]: { input: 10, output: 20 } } });
    await sync.syncModelCatalog();
    expect(await getUsageTariff("openai", FIXTURE)).toMatchObject({
      rates: { input: 10, output: 20 }, pricing: { source: "user" },
    });
  });

  it("publishes sound rates from both small catalogs within an hour and preserves omitted versions until recovery", async () => {
    const sources = [
      ["models.dev", files.PRICING_FILE, '"dev-partial"', 6, 8],
      ["litellm", files.LITELLM_PRICING_FILE, '"lite-partial"', 7, 9],
    ];
    const baseline = {
      "models.dev": modelsDev({ [FIXTURE]: modelRates(2), [RETAINED]: modelRates(4) }),
      litellm: liteRows({ [FIXTURE]: 3, [RETAINED]: 5 }),
    };
    const partial = {
      "models.dev": modelsDev({ [FIXTURE]: modelRates(6), [LATER]: modelRates(8) }),
      litellm: liteRows({ [FIXTURE]: 7, [LATER]: 9 }),
    };
    const recovered = {
      "models.dev": modelsDev({ [FIXTURE]: modelRates(6), [RETAINED]: modelRates(4), [LATER]: modelRates(8) }),
      litellm: liteRows({ [FIXTURE]: 7, [RETAINED]: 5, [LATER]: 9 }),
    };
    const sourceOf = url => url === "https://models.dev/api.json" ? "models.dev" : "litellm";
    getResponse = url => json(baseline[sourceOf(url)], '"initial"');
    expect((await sync.syncModelCatalog()).status).toBe("updated");
    const before = Object.fromEntries(sources.map(([source, file]) => [source, read(file).providers.openai]));
    await sync.startModelCatalogSync();
    getResponse = url => {
      const source = sourceOf(url);
      return json(partial[source], sources.find(([name]) => name === source)[2]);
    };
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    const degraded = {
      status: "degraded", lastVerifiedAt: START, coverageLoss: { missing: 1, incomplete: 0, bulk: false },
    };
    expect(sync.getSyncState().lastResult).toMatchObject({
      status: "partial", sources: { "models.dev": { status: "degraded" }, litellm: { status: "degraded" } },
    });
    const { syncState } = await import("@/app/api/pricing/catalogStatus.js");
    expect(syncState(sync.getSyncState())).toMatchObject({
      lastResult: { status: "partial" }, sources: { "models.dev": degraded, litellm: degraded },
    });
    expect(read(capabilityFile).models).toMatchObject({
      ["openai:" + RETAINED]: { vision: true }, ["openai:" + LATER]: { vision: true },
    });
    const { createCatalogPricingReader } = await import("open-sse/providers/catalogPricingReader.js");
    const written = {};
    for (const [source, file, etag, changedRate, newRate] of sources) {
      expect(sync.getSyncState().sources[source]).toMatchObject(degraded);
      written[source] = read(file);
      expect(written[source]).toMatchObject({ etag: null, contentHash: null });
      const { providers, syncedAt } = written[source];
      expect(Date.parse(syncedAt) - Date.parse(START)).toBeLessThanOrEqual(60 * MINUTE);
      expect(providers.openai[RETAINED]).toEqual(before[source][RETAINED]);
      expect(providers.openai[FIXTURE]).toMatchObject({ input: changedRate, validFrom: syncedAt });
      expect(providers.openai[FIXTURE].version).not.toBe(before[source][FIXTURE].version);
      expect(providers.openai[LATER]).toMatchObject({ input: newRate, validFrom: syncedAt });
      const reader = source === "models.dev" ? createCatalogPricingReader(file) : createCatalogPricingReader(null, file);
      expect(reader.getCatalogPricing("openai", LATER)).toMatchObject({ source, rates: { input: newRate } });
      expect(reader.getCatalogPricing("openai", FIXTURE)).toMatchObject({ source, rates: { input: changedRate } });
      expect(await tariffs.getCurrentTariffSnapshot(source, { includeVersions: true })).toMatchObject({ providers });
      expect(await tariffs.getTariffSourceState(source)).toMatchObject({
        partialPayload: { etag, contentHash: createHash("sha256").update(JSON.stringify(partial[source])).digest("hex") },
      });
      const history = await tariffs.listTariffHistory(source, "openai", RETAINED);
      expect(history).toHaveLength(1);
      expect(history[0].rates).toEqual({ input: before[source][RETAINED].input, output: 5, cached: 0.1 });
      unlinkSync(file);
    }

    await boot();
    await sync.startModelCatalogSync();
    for (const [source, file] of sources) {
      expect(read(file)).toEqual(written[source]);
      expect(sync.getSyncState().sources[source]).toMatchObject(degraded);
    }
    fetchMock.mockClear();
    getResponse = unchanged;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock.mock.calls.map(([, options]) => options.headers["if-none-match"]))
      .toEqual(sources.map(([, , etag]) => etag));
    expect(sync.getSyncState().lastResult.status).toBe("partial");
    for (const [source, file] of sources) {
      expect(read(file)).toEqual(written[source]);
      expect(sync.getSyncState().sources[source]).toMatchObject(degraded);
    }

    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = () => new Response(null, { status: 503 });
    expect(await sync.syncModelCatalog()).toBeNull();
    expect(sync.getSyncState().lastResult.status).toBe("error");
    await boot();
    await sync.startModelCatalogSync();
    for (const [source] of sources) {
      expect(sync.getSyncState().sources[source]).toMatchObject({ ...degraded, lastError: "http-503" });
    }

    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = url => json(recovered[sourceOf(url)], '"recovered"');
    expect((await sync.syncModelCatalog()).status).toBe("updated");
    for (const [source, file] of sources) {
      expect(sync.getSyncState().sources[source]).toMatchObject({
        status: "ok", lastVerifiedAt: new Date().toISOString(), coverageLoss: null, lastError: null,
      });
      expect(read(file).providers).toEqual(written[source].providers);
      expect(read(file).etag).toBe('"recovered"');
      expect(await tariffs.getTariffSourceState(source)).not.toHaveProperty("partialPayload");
    }
  });

  it("applies valid changes on an early check without repricing rows with invalid units or lost cache rates", async () => {
    getResponse = url => url.includes("models.dev")
      ? json(modelsDev({ [FIXTURE]: modelRates(), [RETAINED]: modelRates(4) }), '"dev"')
      : json(liteRows({ [FIXTURE]: 3, [RETAINED]: 5 }), '"lite"');
    await sync.startModelCatalogSync();
    await vi.advanceTimersByTimeAsync(MINUTE);
    const dev = read(files.PRICING_FILE).providers.openai[RETAINED];
    const lite = read(files.LITELLM_PRICING_FILE).providers.openai[RETAINED];
    const changed = liteRows({ [FIXTURE]: 7, [RETAINED]: 10 });
    changed[RETAINED].unit = "usd_per_million_tokens";
    getResponse = url => url.includes("models.dev")
      ? json(modelsDev({ [FIXTURE]: modelRates(6), [RETAINED]: { input: 9, output: 8 } }), '"partial-dev"')
      : json(changed, '"partial-lite"');
    stats.emit("pricing:missing");
    await vi.advanceTimersByTimeAsync(15 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(read(files.PRICING_FILE).providers.openai).toMatchObject({ [FIXTURE]: { input: 6 }, [RETAINED]: dev });
    expect(read(files.LITELLM_PRICING_FILE).providers.openai).toMatchObject({ [FIXTURE]: { input: 7 }, [RETAINED]: lite });
    expect(sync.getSyncState().sources).toMatchObject({
      "models.dev": { status: "degraded", coverageLoss: { incomplete: 1 } },
      litellm: { status: "degraded", coverageLoss: { missing: 1 } },
    });
    vi.setSystemTime(Date.now() + 24 * 60 * MINUTE);
    getResponse = unchanged;
    expect((await sync.syncModelCatalog()).status).toBe("partial");
    for (const entry of Object.values(sync.getSyncState().sources)) {
      expect(entry.warning).toBe("not-verified-24h");
    }
  });

  it("keeps a missing alias on its original rate when its former target changes", async () => {
    const key = "openai/" + RETAINED;
    const raw = { ...liteLLM(3), [key]: { alias_of: FIXTURE } };
    getResponse = url => url.includes("models.dev") ? json(modelsDev(), '"dev"') : json(raw, '"aliases"');
    await sync.syncModelCatalog();
    const original = read(files.LITELLM_PRICING_FILE).providers.openai[RETAINED];
    expect(original.aliasOf).toBe(FIXTURE);
    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = url => url.includes("models.dev") ? unchanged() : json(liteLLM(7), '"changed"');
    expect((await sync.syncModelCatalog()).status).toBe("partial");
    expect(files.getCatalogPricing("openai", FIXTURE).rates.input).toBe(7);
    expect(files.getCatalogPricing("openai", RETAINED)).toMatchObject({
      version: original.version, validFrom: START, rates: { input: 3 },
    });
    const { getUsageTariff, getHistoricalUsageTariff } = await import("@/lib/db/repos/pricingRepo.js");
    const db = await (await import("@/lib/db/driver.js")).getAdapter();
    const tariff = { rates: { input: 3 }, pricing: { tariffVersion: Number(original.version) } };
    expect(await getUsageTariff("openai", RETAINED)).toMatchObject(tariff);
    expect(getHistoricalUsageTariff(db, "openai", RETAINED, { at: new Date().toISOString() })).toMatchObject(tariff);
    expect((await tariffs.findTariffAt("litellm", "openai", RETAINED, START)).rates.aliasOf).toBe(FIXTURE);
    expect(await tariffs.listTariffHistory("litellm", "openai", RETAINED)).toHaveLength(1);
  });

  it("keeps the last complete catalog if upstream loses rows or rate components", async () => {
    const rows = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["gpt-fixture-" + i, modelRates()]));
    getResponse = url => url.includes("models.dev") ? json(modelsDev(rows), '"dev"') : json(liteLLM(), '"lite"');
    await sync.syncModelCatalog();
    const original = read(files.PRICING_FILE);
    const caps = read(capabilityFile);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const { "gpt-fixture-0": dropped, ...partial } = rows;
    getResponse = url => url.includes("models.dev") ? json(modelsDev(partial), '"partial"') : json(liteLLM(4), '"lite-2"');
    expect((await sync.syncModelCatalog()).status).toBe("partial");
    expect(sync.getSyncState().sources["models.dev"]).toMatchObject({
      status: "degraded", lastVerifiedAt: START, coverageLoss: { missing: 1, incomplete: 0, bulk: false },
    });
    expect(read(files.PRICING_FILE)).toEqual(original);
    expect(read(capabilityFile)).toEqual(caps);
    expect(files.getCatalogPricing("openai", FIXTURE).rates.input).toBe(4);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const broken = { ...rows, "gpt-fixture-0": { ...dropped, cache_read: -1 } };
    getResponse = url => url.includes("models.dev") ? json(modelsDev(broken), '"incomplete"') : unchanged();
    await sync.syncModelCatalog();
    expect(sync.getSyncState().sources["models.dev"].coverageLoss).toMatchObject({ incomplete: 1, bulk: false });
    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = url => url.includes("models.dev") ? json(modelsDev({ "gpt-fixture-0": dropped }), '"bulk"') : unchanged();
    await sync.syncModelCatalog();
    expect(sync.getSyncState().sources["models.dev"].coverageLoss).toMatchObject({ missing: 7, bulk: true });
    expect(read(files.PRICING_FILE)).toEqual(original);
    expect(read(capabilityFile)).toEqual(caps);
    await vi.advanceTimersByTimeAsync(MINUTE);
    getResponse = url => url.includes("models.dev") ? json({}, '"empty"') : json(liteLLM(), '"lite-3"');
    await sync.syncModelCatalog();
    expect(read(files.PRICING_FILE)).toEqual(original);
    expect(sync.getSyncState().sources["models.dev"].lastVerifiedAt).toBe(START);
  });

  it("does not publish files when the database rejects an older or duplicate check", async () => {
    await sync.syncModelCatalog();
    const prices = read(files.PRICING_FILE);
    const caps = read(capabilityFile);
    getResponse = url => url.includes("models.dev") ? json(modelsDev({ [FIXTURE]: modelRates(100) }), '"other"') : json(liteLLM(20), '"other-lite"');
    expect(await sync.syncModelCatalog()).toBeNull();
    expect(read(files.PRICING_FILE)).toEqual(prices);
    expect(read(capabilityFile)).toEqual(caps);
    expect(files.getCatalogPricing("openai", FIXTURE).rates.input).toBe(3);
  });
});

describe("pricing scheduler", () => {
  it("uses the real pending event and reconciles only usage covered by the first observed rate", async () => {
    const db = await (await import("@/lib/db/driver.js")).getAdapter();
    await sync.startModelCatalogSync();
    await vi.advanceTimersByTimeAsync(10);
    const record = (requestId, timestamp) => usage.saveRequestUsage({
      requestId, timestamp, provider: "openai", model: FIXTURE, usageReported: true, usageKind: "reported",
      tokens: { prompt_tokens: 1000, completion_tokens: 200 }, endpoint: "/v1/responses",
    });
    await record("before", START);
    await record("covered", new Date().toISOString());
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await usage.getPendingUsageModels()).totalRequests).toBe(2);
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const rows = db.all("SELECT requestId, cost, meta FROM usageHistory ORDER BY id");
    expect(rows.map(row => JSON.parse(row.meta).costStatus)).toEqual(["pending", "priced"]);
    expect(rows[1].cost).toBeCloseTo(0.004, 10);
    expect(JSON.parse(rows[1].meta).pricing.source).toBe("litellm");
    expect((await usage.getPendingUsageModels()).totalRequests).toBe(1);
  });

  it("remembers a discovery during an in-flight check without starting parallel requests", async () => {
    await sync.startModelCatalogSync();
    let finish;
    const pending = new Promise(resolve => { finish = resolve; });
    getResponse = async url => { await pending; return scheduleFixture(url); };
    await vi.advanceTimersByTimeAsync(MINUTE);
    sync.requestPricingRefresh();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    finish();
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("uses one listener and one early off-path run per source for 1000 missing price events", async () => {
    await Promise.all([sync.startModelCatalogSync(), sync.startModelCatalogSync()]);
    expect(stats.listenerCount("pricing:missing")).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    getResponse = url => url.includes("models.dev")
      ? json(modelsDev({ [FIXTURE]: modelRates(), [LATER]: modelRates(7) }), '"next"') : unchanged();
    for (let i = 0; i < 1000; i++) stats.emit("pricing:missing");
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(15 * MINUTE - 1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(files.getCatalogPricing("codex", LATER)?.rates.input).toBe(7);
    await vi.advanceTimersByTimeAsync(14 * MINUTE);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("coalesces simultaneous admin checks and does not require a second periodic round", async () => {
    await sync.startModelCatalogSync();
    const first = sync.syncModelCatalog();
    expect(sync.syncModelCatalog()).toBe(first);
    await first;
    getResponse = url => url.includes("models.dev")
      ? json(modelsDev({ [FIXTURE]: modelRates(), [LATER]: modelRates(7) }), '"next"') : unchanged();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(files.getCatalogPricing("codex", LATER)?.rates.input).toBe(7);
  });

  it("reconciles usage in the background after both sources settle", async () => {
    const reconcile = vi.spyOn(usage, "reconcilePendingUsage");
    let settle;
    const held = new Promise(resolve => { settle = resolve; });
    getResponse = url => url.includes("models.dev") ? json(modelsDev(), '"dev"') : held;
    const run = sync.syncModelCatalog();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcile).not.toHaveBeenCalled();
    settle(json(liteLLM(), '"lite"'));
    await run;
    expect(reconcile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(reconcile).toHaveBeenCalledOnce();
    await expect(reconcile.mock.results[0].value).resolves.toMatchObject({ done: true });
  });

  it("honors 429 and increasing retries while the other source remains healthy", async () => {
    let calls = 0;
    getResponse = url => {
      if (url.includes("models.dev")) return calls++
        ? new Response(null, { status: 429 })
        : new Response(null, { status: 429, headers: { "retry-after": "1200" } });
      return json(liteLLM(), '"lite"');
    };
    await sync.startModelCatalogSync();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sync.getSyncState().sources.litellm.status).toBe("ok");
    expect(sync.getSyncState().sources["models.dev"].lastError).toBe("http-429");
    const firstRetry = Date.parse(sync.getSyncState().sources["models.dev"].retryAt);
    expect(firstRetry - Date.now()).toBe(20 * MINUTE);
    await boot();
    await sync.startModelCatalogSync();
    expect(Date.parse(sync.getSyncState().sources["models.dev"].retryAt)).toBe(firstRetry);
    stats.emit("pricing:missing");
    await vi.advanceTimersByTimeAsync(20 * MINUTE - 1);
    expect(calls).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls).toBe(2);
    expect(Date.parse(sync.getSyncState().sources["models.dev"].retryAt) - Date.now()).toBe(30 * MINUTE);
  });

  it("does not start network checks during build, upgrade handoff or scheduled off mode", async () => {
    vi.stubEnv("NEXT_PHASE", "phase-production-build");
    await sync.startModelCatalogSync();
    expect(await sync.syncModelCatalog()).toBeNull();
    vi.stubEnv("NEXT_PHASE", "");
    globalThis.__proxyRouteHandoff = {};
    await sync.startModelCatalogSync();
    expect(await sync.syncModelCatalog()).toBeNull();
    delete globalThis.__proxyRouteHandoff;
    vi.stubEnv("MODEL_CATALOG_SYNC", "off");
    await sync.startModelCatalogSync();
    sync.requestPricingRefresh();
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(stats.listenerCount("pricing:missing")).toBe(0);
  });
});
