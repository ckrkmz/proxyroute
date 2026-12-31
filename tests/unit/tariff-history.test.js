import { once } from "node:events";
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { catalogLookup } = vi.hoisted(() => ({ catalogLookup: vi.fn() }));
vi.mock("open-sse/providers/catalogPricingFile.js", () => ({ getCatalogPricing: catalogLookup }));

const provider = "openrouter";
const model = "vendor/family/Model:free";
const source = "litellm";
const time = day => `2026-01-${String(day).padStart(2, "0")}T00:00:00.000Z`;
const rateA = {
  input: 0, output: 4, cached: 0.25, cache_creation: 2, reasoning: 5,
  tiers: [{ above: 20_000, input: 2, output: 6 }],
  serviceTiers: { priority: { input: 3, output: 7 } },
};
const rateB = { input: 2, output: 4 };

let dir;
let db;
let history;

async function boot() {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  vi.resetModules();
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  history = await import("@/lib/db/repos/tariffHistoryRepo.js");
}

function save(day, rates = rateA, rest = {}) {
  return history.saveTariffSnapshot({
    source, checkedAt: time(day), syncedAt: time(day),
    etag: `"fixture-${day}"`, contentHash: `fixture-${day}`,
    providers: { [provider]: { [model]: rates } },
    ...rest,
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "proxyroute-tariff-"));
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("DATA_DIR", join(dir, "data"));
  vi.stubEnv("MODEL_CATALOG_SYNC", "off");
  catalogLookup.mockReset();
  await boot();
});

afterEach(() => {
  global._dbAdapter?.instance?.close();
  delete global._dbAdapter;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

describe("SQLite tariff history", () => {
  it("upgrades schema 18 additively, backs it up, and can replay migration 19", async () => {
    db.exec(`
      DROP TABLE tariffCurrent;
      DROP TABLE tariffVersions;
      DROP TABLE tariffSourceState;
      INSERT INTO kv VALUES ('pricing','fixture','{"old":{"input":4,"output":5}}');
      INSERT INTO usageHistory(timestamp,cost) VALUES ('${new Date().toISOString()}', 1.25);
      UPDATE _meta SET value='18' WHERE key IN ('schemaVersion','backupSchemaVersion')
    `);
    await boot();
    expect(db.get("SELECT value FROM _meta WHERE key = 'schemaVersion'").value).toBe("19");
    expect(db.get("SELECT cost FROM usageHistory").cost).toBe(1.25);
    expect(JSON.parse(db.get("SELECT value FROM kv WHERE scope = 'pricing' AND key = 'fixture'").value))
      .toEqual({ old: { input: 4, output: 5 } });
    expect(readdirSync(join(dir, "data/db/backups")).some(name => name.startsWith("schema-18-to-19"))).toBe(true);
    expect(await history.getTariffSourceState(source)).toBeNull();

    await save(2);
    const saved = await history.findTariffAt(source, provider, model, time(2));
    const { default: migration } = await import("@/lib/db/migrations/019-tariff-history.js");
    db.transaction(() => migration.up(db));
    expect(await history.getTariffVersion(saved.version)).toEqual(saved);
  });

  it("keeps repeated rates stable across restart and retains each A → B → A revision", async () => {
    expect(await save(2)).toMatchObject({ applied: true, versionsAdded: 1 });
    const first = await history.findTariffAt(source, provider, model, time(2));
    await boot();
    const reordered = Object.fromEntries(Object.entries(rateA).reverse());
    expect(await save(3, reordered)).toMatchObject({ versionsAdded: 0, state: { lastChangedAt: time(2) } });
    expect(await save(3, rateB)).toMatchObject({ applied: false, versionsAdded: 0 });
    await save(4, rateB);
    await save(5);
    const versions = await history.listTariffHistory(source, provider, model);
    expect(versions.map(({ effectiveFrom, rates }) => [effectiveFrom, rates]))
      .toEqual([[time(5), rateA], [time(4), rateB], [time(2), rateA]]);
    expect(versions.map(row => row.effectiveTo)).toEqual([null, time(5), time(4)]);
    expect(first.unit).toBe("usd_per_million_tokens");
    expect(new Set(versions.map(row => row.version)).size).toBe(3);
    expect(await history.getTariffVersion(first.version)).toEqual({ ...first, effectiveTo: time(4) });
    expect(await history.findTariffAt(source, provider, model, time(1))).toBeNull();
    expect(await history.findTariffAt(source, provider, model, time(3))).toEqual({ ...first, effectiveTo: time(4) });
    expect(await history.findTariffAt(source, provider, "Model:free", time(5))).toBeNull();
    expect(await history.findTariffAt(source, provider, model.toLowerCase(), time(5))).toBeNull();
    expect(await history.findTariffAt("models.dev", provider, model, time(5))).toBeNull();
  });

  it("uses explicit per-row dates and exposes future rates only at their effective date", async () => {
    await save(4);
    await save(5, { rates: rateB, effectiveFrom: "2026-01-02" }, { effectiveFrom: time(3) });
    await save(6, rateA, { effectiveFrom: "2026-01-08T02:00:00+02:00" });
    expect(await save(7, rateA, { effectiveFrom: time(8) })).toMatchObject({ versionsAdded: 0 });
    const records = await history.listTariffHistory(source, provider, model);
    expect(records.map(row => row.effectiveFrom)).toEqual([time(8), time(4), time(2)]);
    expect(await history.findCurrentTariff(source, provider, model, time(7))).toEqual(records[1]);
    expect(await history.findCurrentTariff(source, provider, model, time(8))).toEqual(records[0]);
    expect(await history.findTariffAt(source, provider, model, time(2))).toEqual(records[2]);
    await expect(save(9, { ...rateA, effectiveFrom: "2026-02-30" })).rejects.toThrow("Invalid tariff effectiveFrom");
    expect(await history.getTariffSourceState(source)).toMatchObject({ lastCheckedAt: time(7) });
    await save(10, rateB, { syncedAt: time(9) });
    expect(await history.findTariffAt(source, provider, model, time(9))).toEqual({ ...records[0], effectiveTo: time(10) });
    expect(await history.findTariffAt(source, provider, model, time(10))).toMatchObject({ effectiveFrom: time(10), rates: rateB });
  });

  it("optionally includes the effective row version and validity in the catalog mirror", async () => {
    await save(2);
    await save(4, rateB);
    await save(5, rateA, { effectiveFrom: time(7) });
    const snapshot = await history.getCurrentTariffSnapshot(source, { at: time(5), includeVersions: true });
    const current = await history.findCurrentTariff(source, provider, model, time(5));
    expect(snapshot.providers[provider][model]).toEqual({ ...rateB, version: String(current.version), validFrom: time(4), validTo: time(7) });
    expect((await history.getCurrentTariffSnapshot(source, { at: time(5) })).providers[provider][model]).toEqual(rateB);
    expect((await history.getCurrentTariffSnapshot(source, { at: time(7), includeVersions: true })).providers[provider][model])
      .toMatchObject({ ...rateA, validFrom: time(7), validTo: null });
  });

  it("replaces only that source's membership while retaining previous records", async () => {
    const otherModel = "__proto__";
    await save(2, rateA, { source: "models.dev" });
    await save(2);
    await save(3, rateB, { providers: { [provider]: { [otherModel]: rateB } } });
    expect((await history.getCurrentTariffSnapshot(source, { at: time(3) })).providers)
      .toEqual({ [provider]: { [otherModel]: rateB } });
    expect((await history.getCurrentTariffSnapshot("models.dev", { at: time(3) })).providers)
      .toEqual({ [provider]: { [model]: rateA } });
    expect(await history.findCurrentTariff(source, provider, model, time(3))).toBeNull();
    expect(await history.findTariffAt(source, provider, model, time(2))).toMatchObject({ rates: rateA, effectiveTo: time(3) });
    await save(5);
    expect(await history.findTariffAt(source, provider, model, time(3))).toBeNull();
    expect(await history.findTariffAt(source, provider, model, time(5))).toMatchObject({ effectiveFrom: time(5) });
  });

  it("rejects empty snapshots and closes withdrawn future schedules", async () => {
    await save(1);
    await save(2, rateB, { effectiveFrom: time(8) });
    await expect(save(3, rateA, { providers: {} })).rejects.toThrow("Empty tariff snapshot");
    expect((await history.getTariffSourceState(source)).lastCheckedAt).toBe(time(2));
    await save(4, rateA, { providers: { [provider]: { other: rateA } } });
    await save(6);
    expect(await history.findTariffAt(source, provider, model, time(5))).toBeNull();
    expect(await history.findTariffAt(source, provider, model, time(8))).toMatchObject({ rates: rateA, effectiveFrom: time(6) });
  });

  it("separates checks, verification and price changes, and discards stale or unsafe status", async () => {
    await save(2);
    const original = await history.getCurrentTariffSnapshot(source, { at: time(2) });
    const failure = await history.recordTariffCheck({
      source, checkedAt: time(4), status: 503, error: "private upstream response body", etag: '"failed"',
    });
    expect(failure).toMatchObject({
      lastCheckedAt: time(4), lastVerifiedAt: time(2), lastSyncedAt: time(2), lastChangedAt: time(2),
      status: "error", lastError: "http-503", etag: '"fixture-2"', contentHash: "fixture-2",
    });
    expect(JSON.stringify(failure)).not.toContain("private upstream response body");
    expect(await save(3, rateB)).toMatchObject({ applied: false });
    expect(await save(5, rateB, { syncedAt: time(1) })).toMatchObject({ applied: false });
    expect(await history.getCurrentTariffSnapshot(source, { at: time(5) })).toEqual(original);
    const unchanged = await history.recordTariffCheck({ source, checkedAt: time(6), status: 304, etag: '"new"' });
    expect(unchanged).toMatchObject({
      lastVerifiedAt: time(6), lastChangedAt: time(2), lastSyncedAt: time(2),
      lastError: null, etag: '"new"', contentHash: "fixture-2", status: "not-modified",
    });
    expect(await history.recordTariffCheck({ source, checkedAt: time(5), error: "timeout" })).toEqual(unchanged);
    expect(await history.listTariffHistory(source, provider, model)).toHaveLength(1);
  });

  it("rolls back versions, membership and source state together when a write fails", async () => {
    await save(2);
    const before = await history.getTariffSourceState(source);
    db.exec(`
      CREATE TRIGGER fail_tariff_test BEFORE INSERT ON tariffVersions
      WHEN NEW.model = 'blocked' BEGIN SELECT RAISE(ABORT, 'fixture insert failure'); END
    `);
    await expect(save(3, rateB, { providers: { [provider]: { [model]: rateB, blocked: rateA } } }))
      .rejects.toThrow("fixture insert failure");
    expect(await history.getTariffSourceState(source)).toEqual(before);
    expect(await history.listTariffHistory(source, provider, model)).toHaveLength(1);
    expect((await history.getCurrentTariffSnapshot(source, { at: time(3) })).providers)
      .toEqual({ [provider]: { [model]: rateA } });
    db.exec("DROP TRIGGER fail_tariff_test");
    expect(await save(3, rateB)).toMatchObject({ applied: true, versionsAdded: 1 });
  });

  it("serializes simultaneous refreshes and ignores a stale write after a competing WAL commit", async () => {
    const [newer, older] = await Promise.all([save(4, rateB), save(3)]);
    expect(newer.applied).toBe(true);
    expect(older.applied).toBe(false);

    const worker = new Worker(`
      const { DatabaseSync } = require('node:sqlite');
      const { parentPort, workerData } = require('node:worker_threads');
      const db = new DatabaseSync(workerData.file);
      db.exec('BEGIN IMMEDIATE');
      db.prepare('UPDATE tariffSourceState SET lastCheckedAt=? WHERE source=?').run(workerData.checkedAt, workerData.source);
      parentPort.on('message', () => {
        db.exec('COMMIT');
        db.close();
        parentPort.close();
      });
      parentPort.postMessage('locked');
    `, { eval: true, workerData: { file: join(dir, "data/db/data.sqlite"), checkedAt: time(6), source } });
    try {
      await once(worker, "message");
      const exit = once(worker, "exit");
      worker.postMessage("commit");
      expect(await save(5)).toMatchObject({ applied: false, state: { lastCheckedAt: time(6) } });
      await expect(exit).resolves.toEqual([0]);
      expect(await history.listTariffHistory(source, provider, model)).toHaveLength(1);
    } finally {
      await worker.terminate();
    }
  });

  it("uses indexed range and key lookups for historical and current prices", async () => {
    await save(2);
    const get = vi.spyOn(db, "get");
    const all = vi.spyOn(db, "all");
    await history.findTariffAt(source, provider, model, time(2));
    await history.listTariffHistory(source, provider, model);
    await history.getCurrentTariffSnapshot(source, { at: time(2) });
    const [asOf] = get.mock.calls;
    const [list, snapshot] = all.mock.calls;
    function plan([sql, params]) {
      return db.all(`EXPLAIN QUERY PLAN ${sql}`, params).map(row => row.detail).join("\n");
    }
    for (const query of [asOf, list, snapshot]) {
      expect(plan(query)).toMatch(/SEARCH tariffVersions USING (?:COVERING )?INDEX idx_tariff_versions_effective/);
      expect(plan(query)).not.toMatch(/SCAN tariffVersions|USE TEMP B-TREE/);
    }
    expect(plan(snapshot)).toMatch(/SEARCH current USING COVERING INDEX/);
  });

  it.each(["litellm", "models.dev"])("adds an exact persistent %s reference and preserves pricing fallbacks", async pricingSource => {
    const { getUsageTariff, updatePricing } = await import("@/lib/db/repos/pricingRepo.js");
    const hit = { provider, model, source: pricingSource, kind: "gateway", syncedAt: time(2) };
    catalogLookup.mockImplementation((_provider, _model, options) => ({
      ...hit, rates: options?.serviceTier === "priority" ? rateA.serviceTiers.priority : rateA,
    }));
    const fallback = await getUsageTariff(provider, model);
    expect(fallback.pricing).toMatchObject({ source: pricingSource, ref: `${provider}/${model}`, kind: "gateway", version: time(2) });
    expect(fallback.pricing).not.toHaveProperty("tariffVersion");

    await save(2, rateB, { source: pricingSource });
    expect(await getUsageTariff(provider, model)).toEqual(fallback);
    await save(3, rateA, { source: pricingSource });
    const current = await history.findCurrentTariff(pricingSource, provider, model);
    const selected = await getUsageTariff(provider, model, { serviceTier: "priority" });
    expect(catalogLookup).toHaveBeenLastCalledWith(provider, model, { serviceTier: "priority" });
    expect(selected).toEqual({
      rates: rateA.serviceTiers.priority, pricing: { ...fallback.pricing, serviceTier: "priority", tariffVersion: current.version },
    });

    await updatePricing({ [provider]: { [model]: { ...rateA, serviceTiers: { priority: rateB } } } });
    const custom = await getUsageTariff(provider, model, { serviceTier: "priority" });
    expect(custom).toMatchObject({
      rates: rateB, pricing: { source: "user", kind: "custom", updatedAt: expect.any(String) },
    });
    expect(custom.pricing).not.toHaveProperty("tariffVersion");
  });
});

it("restores added, changed and deleted prices at import time and rolls back pricing and history together", async () => {
  const { exportDb, importDb, saveRequestUsage } = await import("@/lib/db/index.js");
  const { openConfiguration } = await import("@/lib/db/helpers/configurationBackup.js");
  const { getPricing, getPricingTariffs, updatePricing, resetPricing } = await import("@/lib/db/repos/pricingRepo.js");
  const password = "synthetic-backup-password-for-test";
  const rates = value => ({ input: value, output: value });
  const priceRows = () => db.all("SELECT * FROM kv WHERE scope IN ('pricing', 'pricingHistory') ORDER BY scope, key");
  const recordUsage = (requestId, model, pricingAt) => saveRequestUsage({
    requestId, provider, model, pricingModel: model, pricingAt, timestamp: time(5),
    tokens: { prompt_tokens: 100, completion_tokens: 10 }, usageKind: "reported", usageReported: true,
  });

  try {
    vi.setSystemTime(new Date(time(2)));
    await updatePricing({ [provider]: { "lab/restore-edit": rates(7), "lab/restore-add": rates(4) } });
    const payload = await openConfiguration(password, await exportDb(password));
    expect(payload).not.toHaveProperty("pricingHistory");
    vi.setSystemTime(new Date(time(3)));
    await updatePricing({ [provider]: { "lab/restore-edit": rates(3), "lab/restore-delete": rates(8) } });
    await resetPricing(provider, "lab/restore-add");
    expect((await getPricing())[provider]["lab/restore-edit"]).toEqual(rates(3));

    vi.setSystemTime(new Date(time(4)));
    const before = priceRows();
    db.exec(`CREATE TRIGGER deny_pricing_fixture BEFORE UPDATE ON kv
      WHEN new.scope = 'pricing' BEGIN SELECT RAISE(ABORT, 'fixture restore failure'); END`);
    await expect(importDb(payload)).rejects.toThrow("fixture restore failure");
    expect(priceRows()).toEqual(before);
    db.exec("DROP TRIGGER deny_pricing_fixture");

    await importDb(payload);
    expect((await getPricing())[provider]["lab/restore-edit"]).toEqual(rates(7));
    expect((await getPricingTariffs(provider, "lab/restore-add")).applied.pricing.validFrom).toBe(time(4));
    expect((await getPricingTariffs(provider, "lab/restore-delete")).applied.rates).toBeNull();
    const fixtures = [
      ["lab/restore-edit", 3, 7], ["lab/restore-add", 0, 4], ["lab/restore-delete", 8, 0],
    ];
    for (const [model, old, restored] of fixtures) {
      await recordUsage(`${model}-in-flight`, model, time(3));
      await recordUsage(`${model}-after`, model, time(4));
      const cost = when => db.get("SELECT cost FROM usageHistory WHERE requestId = ?", [`${model}-${when}`]).cost;
      expect(cost("in-flight")).toBe(old * 110 / 1_000_000);
      expect(cost("after")).toBe(restored * 110 / 1_000_000);
    }
    const after = priceRows();
    vi.setSystemTime(new Date(time(5)));
    await importDb(payload);
    await updatePricing({ [provider]: { "lab/restore-edit": { output: 7, input: 7 } } });
    expect(priceRows()).toEqual(after);
  } finally {
    vi.useRealTimers();
  }
});

it("matches a discrete-time oracle across 224 seeded sequences of pricing and usage operations", async () => {
  const { importDb, saveRequestUsage } = await import("@/lib/db/index.js");
  const { getPricingTariffs, resetAllPricing, resetPricing, updatePricing } = await import("@/lib/db/repos/pricingRepo.js");
  const { reconcilePendingUsage } = await import("@/lib/db/repos/pendingUsage.js");
  const ids = ["lab/oracle-a", "lab/oracle-b"];
  const clock = tick => new Date(Date.parse(time(3)) + tick).toISOString();
  const rates = n => ({ input: n, output: n });
  const cost = n => (n ?? 0) * 110 / 1_000_000;
  const pricingSql = "INSERT OR REPLACE INTO kv VALUES ('pricing', ?, ?)";
  const readPricing = () => JSON.parse(db.get("SELECT value FROM kv WHERE scope='pricing' AND key=?", [provider])?.value ?? "{}");
  const readCost = id => db.get("SELECT cost FROM usageHistory WHERE requestId=?", [id])?.cost;
  const tokens = { prompt_tokens: 100, completion_tokens: 10 };

  // The oracle keeps a value for every millisecond of the small test clock.
  // A legacy writer touches only the live column. A versioned writer freezes
  // the prior observations and fills the remaining clock with the new value.
  const steps = 28;
  const oracle = () => ({
    live: null, written: null, lastWrite: 0, legacyAt: null,
    displayed: Array(steps + 1).fill(null), proven: Array(steps + 1).fill(null),
  });
  function expected(cell, tick, settling) {
    const grid = settling ? cell.proven : cell.displayed;
    if (cell.live === cell.written) return grid[tick];
    const boundary = cell.legacyAt ?? cell.lastWrite;
    if (tick < boundary) return grid[tick];
    return settling && cell.legacyAt === null ? null : cell.live;
  }
  function write(cell, tick, next) {
    if (cell.live === next) return;
    for (let t = 0; t < tick; t++) {
      cell.displayed[t] = expected(cell, t, false);
      cell.proven[t] = expected(cell, t, true);
    }
    cell.lastWrite = tick;
    cell.written = next;
    cell.live = next;
    cell.displayed.fill(next, tick);
    cell.proven.fill(next, tick);
  }

  try {
    for (let seed = 1; seed <= 224; seed++) {
      let random = seed;
      function pick(limit) {
        random ^= random << 13;
        random ^= random >>> 17;
        random ^= random << 5;
        return (random >>> 0) % limit;
      }
      db.exec("DELETE FROM kv WHERE scope IN ('pricing', 'pricingHistory'); DELETE FROM usageHistory; DELETE FROM usageDaily");
      const cells = ids.map(oracle);
      let archive = {};
      let saved = ids.map(() => null);
      let tick = 0;
      const sequence = [];
      const pending = [];
      const settle = async () => {
        await reconcilePendingUsage();
        for (const row of pending) {
          row.cost ||= cost(expected(row.cell, row.start, true));
          expect(readCost(row.id)).toBe(row.cost);
        }
      };

      try {
        for (let step = 0; step < steps; step++) {
          const op = ["write", "delete", "reset", "backup", "restore", "legacy-write", "legacy-undated",
            "legacy-delete", "request", "late-request", "settle", "advance"][pick(12)];
          const index = pick(ids.length);
          const cell = cells[index];
          const model = ids[index];
          const number = [1, 3, 7][pick(3)];
          const start = op === "late-request" ? pick(tick + 1) : tick;
          vi.setSystemTime(new Date(clock(tick)));
          sequence.push({ tick, op, model, number, start });
          switch (op) {
            case "write":
              await updatePricing({ [provider]: { [model]: rates(number) } });
              write(cell, tick, number);
              break;
            case "delete":
              await resetPricing(provider, model);
              write(cell, tick, null);
              break;
            case "reset":
              await resetAllPricing();
              cells.forEach(product => write(product, tick, null));
              break;
            case "backup":
              archive = readPricing();
              saved = cells.map(product => product.live);
              break;
            case "restore":
              await importDb({ settings: {}, pricing: { [provider]: archive } });
              cells.forEach((product, i) => write(product, tick, saved[i]));
              break;
            case "legacy-write":
            case "legacy-undated":
            case "legacy-delete": {
              const prices = readPricing();
              const updatedAt = op === "legacy-write" ? clock(tick) : undefined;
              cell.live = op === "legacy-delete" ? null : number;
              cell.legacyAt = updatedAt ? tick : null;
              if (cell.live === null) delete prices[model];
              else prices[model] = { ...rates(number), updatedAt };
              db.run(pricingSql, [provider, JSON.stringify(prices)]);
              break;
            }
            case "request":
            case "late-request": {
              const id = `oracle-${seed}-${step}`;
              await saveRequestUsage({ requestId: id, provider, model, pricingModel: model,
                pricingAt: clock(start), timestamp: clock(tick), tokens, usageKind: "reported", usageReported: true });
              const amount = cost(expected(cell, start, false));
              expect(readCost(id)).toBe(amount);
              if (amount === 0) pending.push({ id, cell, start, cost: 0 });
              break;
            }
            case "settle":
              await settle();
              break;
            case "advance":
              tick++;
              continue;
          }
          const current = await getPricingTariffs(provider, model);
          expect(current.applied.rates?.input ?? null).toBe(cell.live);
        }
        await settle();
      } catch (error) {
        throw new Error(`Seed ${seed}, sequence ${JSON.stringify(sequence)}`, { cause: error });
      }
    }
  } finally {
    vi.useRealTimers();
  }
}, 45_000);
