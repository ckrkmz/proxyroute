import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { usageDailyKeys } from "../../src/lib/db/helpers/usageDaily.js";
import historyMigration from "../../src/lib/db/migrations/019-tariff-history.js";
import initial from "../../src/lib/db/migrations/001-initial.js";

const script = fileURLToPath(new URL("../../scripts/ops/reprice-usage.mjs", import.meta.url));
const timestamp = "2026-11-24T01:00:00Z";
const day = "2026-11-23"; // The server is in America/Los_Angeles.
const provider = "codex";
const model = "gpt-6.2-astra";
const connectionId = "fixture-connection-123456789";
const apiKey = "fixture-key-fingerprint-123456789";
const endpoint = "/v1/chat/completions";
const updatedAt = "2026-11-20T12:00:00.000Z";
const validFrom = "2026-11-21T00:00:00Z";
const syncedAt = "2026-12-03T00:00:00Z";
const oldPricing = { source: "default", version: "2026-11-23", matched: false };
const settledPricing = { source: "user", version: "2026-11-23" };
const tokens = { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 20, cache_creation_input_tokens: 0 };
const pending = { costStatus: "pending", usageKind: "reported", usageReported: true };
const basicRates = { input: 10, output: 20, cached: 5 };
const expectedCost = 0.00038; // 80×2 + 20×1 + 50×4 USD per million
const otherTables = ["_meta", "budgetReservations", "apiKeys", "requestDetails", "auditLog", "usageAttempts"];

let dataDir, dbDir, dbPath, backupsDir, db;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), "reprice-usage-"));
  dbDir = path.join(dataDir, "db");
  dbPath = path.join(dbDir, "data.sqlite");
  backupsDir = path.join(dbDir, "backups");
  mkdirSync(dbDir);
  db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  initial.up(db);
  db.exec("CREATE TABLE IF NOT EXISTS usageAttempts (id TEXT PRIMARY KEY, requestId TEXT, cost REAL)");
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function runCli(args = [], env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { HOME: dataDir, DATA_DIR: dataDir, MODEL_CATALOG_SYNC: "off", TZ: "America/Los_Angeles", ...env },
  });
}

function insertUsage(requestId, options = {}) {
  const row = { timestamp, provider, model, connectionId, apiKey, endpoint, tokens, cost: 0, pricing: oldPricing, ...options };
  db.prepare(`INSERT INTO usageHistory(requestId, timestamp, provider, model, connectionId, apiKey, endpoint,
              promptTokens, completionTokens, tokens, cost, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(requestId, row.timestamp, row.provider, row.model, row.connectionId, row.apiKey, row.endpoint,
      row.promptTokens ?? row.tokens.prompt_tokens ?? 0, row.completionTokens ?? row.tokens.completion_tokens ?? 0,
      JSON.stringify(row.tokens), row.cost, JSON.stringify({ ...pending, pricing: row.pricing, ...row.meta }));
}

function insertDay(data, date = day) {
  db.prepare("INSERT INTO usageDaily (dateKey, data) VALUES (?, ?)").run(date, JSON.stringify(data));
}

function history(conn = db) {
  return conn.prepare("SELECT requestId, cost, meta FROM usageHistory ORDER BY id").all();
}

function daily(conn = db) {
  return conn.prepare("SELECT * FROM usageDaily ORDER BY dateKey").all();
}

function catalog(source = "models.dev", providers = { openai: { [model]: basicRates } }, metadata = {}) {
  const file = source === "models.dev" ? "model-pricing.json" : "litellm-pricing.json";
  writeFileSync(path.join(dataDir, file), JSON.stringify({
    v: 2, source, syncedAt, validFrom, unit: "usd_per_million_tokens", providers, ...metadata,
  }));
}

function zeroDay(entries = [{}]) {
  const aggregate = { cost: 0 };
  for (const entry of entries) {
    for (const [bucket, key] of Object.entries(usageDailyKeys({ provider, model, connectionId, apiKey, endpoint, ...entry }))) {
      if (key != null) (aggregate[bucket] ??= {})[key] = { cost: 0 };
    }
  }
  return aggregate;
}

function costCounters(aggregate) {
  return [aggregate, ...Object.keys(usageDailyKeys({})).flatMap(group => Object.values(aggregate[group] ?? {}))];
}

function seedOverride() {
  db.prepare("INSERT INTO kv(scope, key, value) VALUES ('pricing', ?, ?)")
    .run(provider, JSON.stringify({ [model]: { input: 2, output: 4, cached: 1, updatedAt } }));
}

describe("reprice proven pending usage", () => {
  it("updates only tracked pending coverage and leaves zero-price candidates pending", () => {
    const freeModel = "gpt-fixture-coverage-free";
    catalog("models.dev", { openai: { [model]: basicRates, [freeModel]: { input: 0, output: 0, cached: 0 } } });
    insertUsage("legacy");
    insertUsage("new", { meta: { dailyPendingCostCounted: true } });
    insertUsage("free", { meta: { dailyPendingCostCounted: true, resolvedModel: freeModel } });
    const dayData = zeroDay();
    for (const counter of costCounters(dayData)) {
      Object.assign(counter, { requests: 3, unknownCosts: 2, pendingCosts: 2, costCoverageIncomplete: true });
    }
    insertDay(dayData);
    const before = { history: history(), daily: daily() };
    const dry = runCli();
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("Total: 2 rows");
    expect({ history: history(), daily: daily() }).toEqual(before);

    const applied = runCli(["--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain("Total: 2 rows");
    const rows = history();
    expect(rows[0].cost).toBe(0.0019);
    expect(rows[1].cost).toBe(0.0019);
    expect(JSON.parse(rows[1].meta)).toMatchObject({ costStatus: "priced", dailyPendingCostCounted: false });
    expect(rows[2]).toEqual(before.history[2]);
    for (const counter of costCounters(JSON.parse(daily()[0].data))) {
      expect(counter).toMatchObject({ requests: 3, cost: 0.0038, unknownCosts: 1, pendingCosts: 1, costCoverageIncomplete: true });
    }
    const after = { history: rows, daily: daily() };
    const retry = runCli(["--apply"]);
    expect(retry.status, retry.stderr).toBe(0);
    expect(retry.stdout).toContain("Total: 0 rows");
    expect({ history: history(), daily: daily() }).toEqual(after);
  });

  it("previews and applies only the eligible row, preserves counters and takes a private backup", () => {
    catalog();
    seedOverride();
    insertUsage("historical");
    insertUsage("already-priced", { cost: 1.25 });
    insertUsage("settled", { pricing: settledPricing });
    insertUsage("custom-zero", { pricing: { source: "user", kind: "custom", updatedAt } });
    insertUsage("no-tokens", { tokens: { prompt_tokens: 0, completion_tokens: 0 } });
    const counter = { requests: 5, promptTokens: 400, completionTokens: 200, cachedTokens: 80, cost: 1.25 };
    const initialDay = {
      ...counter,
      byProvider: { [provider]: counter },
      byModel: { [`${model}|${provider}`]: { ...counter, rawModel: model, provider } },
      byAccount: { [connectionId]: counter },
      byApiKey: { [`${apiKey}|${model}|${provider}`]: { ...counter, apiKey } },
      byEndpoint: { [`${endpoint}|${model}|${provider}`]: { ...counter, endpoint } },
    };
    insertDay(initialDay);
    db.exec(`INSERT INTO _meta VALUES ('totalRequestsLifetime', '40');
      INSERT INTO apiKeys(id, key_ciphertext, createdAt, budget)
        VALUES ('key', 'fixture', '2026-11-01', '{"costLimitMicros":1000}');
      INSERT INTO budgetReservations(requestId, keyId, createdAt, state, policy, reservedTokens, reservedMicros)
        VALUES ('other', 'key', '2026-11-01', 'settled', '{}', 150, 0);
      INSERT INTO requestDetails(id, timestamp, data) VALUES ('historical', '2026-11-01', '{}');
      INSERT INTO usageAttempts(id, requestId, cost) VALUES ('historical-attempt', 'historical', 0);
      INSERT INTO auditLog(timestamp, actorRole, actor, action, result, detail)
        VALUES ('2026-11-01', 'admin', 'fixture', 'action', 'success', '{}');`);
    const protectedRows = () => otherTables.map(table => db.prepare(`SELECT * FROM ${table}`).all());
    const before = { history: history(), daily: daily(), protected: protectedRows() };

    const dry = runCli();
    expect(dry.status, dry.stderr).toBe(0);
    expect(dry.stdout).toContain("DRY RUN | TZ: America/Los_Angeles");
    expect(dry.stdout).toContain(day);
    expect(dry.stdout).toContain("Total: 1 rows, 150 tokens, $0.00038");
    expect(dry.stdout).toContain("Skipped: 1 budget settlements");
    expect(dry.stdout).not.toContain(apiKey);
    expect(dry.stdout).not.toContain(connectionId);
    expect(history()).toEqual(before.history);
    expect(daily()).toEqual(before.daily);
    expect(existsSync(backupsDir)).toBe(false);

    const applied = runCli(["--apply"]);
    expect(applied.status, applied.stderr).toBe(0);
    expect(applied.stdout).toContain("Total: 1 rows");
    const [repriced, ...unchanged] = history();
    expect(repriced.cost).toBeCloseTo(expectedCost, 12);
    expect(JSON.parse(repriced.meta)).toEqual({
      ...pending, costStatus: "priced",
      pricing: {
        source: "user", kind: "custom", apiEquivalent: true, matched: true, ref: `${provider}/${model}`,
        updatedAt, version: updatedAt, validFrom: updatedAt, validTo: null,
        rates: { input: 2, output: 4, cached: 1 }, promptTokens: 100,
        repricedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), repricedFrom: oldPricing,
      },
    });
    expect(unchanged).toEqual(before.history.slice(1));
    const actual = JSON.parse(daily()[0].data);
    expect(actual.cost).toBeCloseTo(1.25 + expectedCost, 12);
    actual.cost = counter.cost;
    for (const bucket of ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"]) {
      const [value] = Object.values(actual[bucket]);
      expect(value.cost).toBeCloseTo(1.25 + expectedCost, 12);
      value.cost = counter.cost;
    }
    expect(actual).toEqual(initialDay);
    expect(protectedRows()).toEqual(before.protected);

    const backups = readdirSync(backupsDir);
    expect(backups).toHaveLength(1);
    expect(backups[0]).toMatch(/^pre-reprice-\d{4}-.*Z\.sqlite$/);
    const backupPath = path.join(backupsDir, backups[0]);
    if (process.platform !== "win32") expect(statSync(backupPath).mode & 0o777).toBe(0o600);
    const backup = new DatabaseSync(backupPath, { readOnly: true });
    try {
      expect(history(backup)).toEqual(before.history);
      expect(daily(backup)).toEqual(before.daily);
    } finally {
      backup.close();
    }

    const after = { history: history(), daily: daily() };
    const second = runCli(["--apply"]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Total: 0 rows, 0 tokens, $0.00");
    expect(history()).toEqual(after.history);
    expect(daily()).toEqual(after.daily);
    expect(readdirSync(backupsDir)).toEqual(backups);
  });

  it("filters inclusive local dates and provider and preserves rows with incomplete daily data", () => {
    catalog();
    const localOnly = { connectionId: null, apiKey: null, endpoint: null, pricing: null };
    insertUsage("local-midnight", { ...localOnly, endpoint, meta: { dailyEndpoint: null } });
    insertUsage("next-local-day", { timestamp: "2026-11-24T08:00:00Z" });
    insertUsage("other-provider", { provider: "openai" });
    insertUsage("no-daily", { timestamp: "2026-11-23T01:00:00Z" });
    insertUsage("missing-counters");
    insertDay(zeroDay([localOnly]));
    const before = history();

    const result = runCli(["--apply", "--db", dbPath, "--from", "2026-11-22", "--to", day, "--provider", provider], { DATA_DIR: "" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Total: 1 rows, 150 tokens");
    expect(result.stdout).toContain("1 entries without a usable daily row, 3 missing or invalid cost counters");
    const [local, ...unchanged] = history();
    expect(local.cost).toBeCloseTo(0.0019, 12);
    expect(unchanged).toEqual(before.slice(1));
    expect(JSON.parse(local.meta).pricing).toMatchObject({
      source: "models.dev", version: syncedAt, validFrom, ref: `openai/${model}`, kind: "vendor", repricedFrom: null,
    });
    expect(daily()).toHaveLength(1);
    const actual = JSON.parse(daily()[0].data);
    expect(actual).toEqual({
      cost: local.cost,
      byProvider: { [provider]: { cost: local.cost } },
      byModel: { [`${model}|${provider}`]: { cost: local.cost } },
      byApiKey: { [`local-no-key|${model}|${provider}`]: { cost: local.cost } },
      byEndpoint: { [`Unknown|${model}|${provider}`]: { cost: local.cost } },
    });
  });

  it("prefers LiteLLM for vendor rates and models.dev for exact gateway products", () => {
    const gatewayModel = `lab/${model}:tee`;
    const priority = {
      input: 13, output: 20, cached: 1, cache_creation: 3, cache_creation_1h: 9, reasoning: 30,
      tiers: [{ above: 1000, input: 3, output: 10, cached: 0.2, cache_creation: 2.5, cache_creation_1h: 6, reasoning: 15 }],
    };
    catalog("models.dev", { openai: { [model]: basicRates }, openrouter: { [gatewayModel]: basicRates } });
    catalog("litellm", {
      openai: { [model]: { ...basicRates, serviceTiers: { priority: { ...priority, version: "published-priority" } } } },
      openrouter: { [gatewayModel]: { input: 1, output: 2, cached: 0 }, [`lab/${model}:free`]: { input: 0, output: 0, cached: 0 } },
    });
    const alias = "gpt-fixture-alias";
    const vendor = { model: alias, meta: { resolvedModel: model, serviceTier: "priority" }, tokens: {
      prompt_tokens: 1200, completion_tokens: 200, total_tokens: 1400, cached_tokens: 150,
      cache_creation_input_tokens: 50, cache_creation_1h_input_tokens: 20, reasoning_tokens: 40,
    } };
    const gateway = { provider: "openrouter", model: gatewayModel };
    insertUsage("subscription", vendor);
    insertUsage("gateway", gateway);
    insertUsage("gateway-free", { ...gateway, model: `lab/${model}:free` });
    insertUsage("gateway-wrong-variant", { ...gateway, model: `lab/${model}` });
    insertDay(zeroDay([vendor, gateway]));
    const before = history();

    const result = runCli(["--apply"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Total: 2 rows, 1550 tokens");
    const [subscription, intermediary, ...unchanged] = history();
    // 1000×3 + 150×0.2 + 30×2.5 + 20×6 + 160×10 + 40×15 USD per million.
    expect(subscription.cost).toBeCloseTo(0.005425, 12);
    expect(JSON.parse(subscription.meta).pricing).toMatchObject({
      source: "litellm", serviceTier: "priority", version: "published-priority", ref: `openai/${model}`, apiEquivalent: true,
      rates: { input: 3, output: 10, cached: 0.2, cache_creation: 2.5, cache_creation_1h: 6, reasoning: 15 },
      contextAbove: 1000, promptTokens: 1200,
    });
    expect(intermediary.cost).toBeCloseTo(0.0019, 12);
    expect(JSON.parse(intermediary.meta).pricing).toMatchObject({ source: "models.dev", ref: `openrouter/${gatewayModel}` });
    expect(unchanged).toEqual(before.slice(2));
    const aggregate = JSON.parse(daily()[0].data);
    expect(aggregate.cost).toBeCloseTo(subscription.cost + intermediary.cost, 12);
    expect(aggregate.byModel[`${alias}|${provider}`].cost).toBe(subscription.cost);
  });

  it("applies only explicit validity windows covering the request and never uses snapshot or pattern prices", () => {
    const modelRows = {
      [model]: { ...basicRates, validFrom: timestamp, validTo: "2026-11-24T02:00:00Z" },
      "gpt-fixture-effective-end": { ...basicRates, validFrom, validTo: timestamp },
      "gpt-fixture-future": { ...basicRates, validFrom: syncedAt },
      "gpt-fixture-invalid": { ...basicRates, validFrom: "2026-02-30" },
      "gpt-fixture-observed-only": basicRates,
    };
    catalog("models.dev", { openai: modelRows }, { validFrom: undefined });
    insertUsage("included-start");
    const others = [...Object.keys(modelRows).slice(1), "gpt-6.2-sol", "deepseek-fixture-unknown-9999", "gpt-fixture-legacy-v1"];
    for (const model of others) insertUsage(model, { model });
    catalog("litellm", { openai: { "gpt-fixture-legacy-v1": { ...basicRates, validFrom } } }, { v: 1 });
    insertDay(zeroDay([{}, ...others.map(model => ({ model }))]));
    const before = history();

    const result = runCli(["--apply"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("7 without proven positive pricing");
    expect(history()[0].cost).toBeCloseTo(0.0019, 12);
    expect(history().slice(1)).toEqual(before.slice(1));
    expect(JSON.parse(daily()[0].data).cost).toBe(history()[0].cost);
  });

  it("requires pending metadata, complete canonical measurements and every applicable rate", () => {
    catalog("litellm", { openai: { [model]: basicRates } });
    insertUsage("legacy-zero", { meta: { costStatus: undefined, usageKind: undefined } });
    insertUsage("unknown-status", { meta: { costStatus: "unknown" } });
    insertUsage("already-finalized", { meta: { costStatus: "priced" } });
    insertUsage("marked-settled", { pricing: { source: "models.dev", settled: true } });
    insertUsage("partial", { meta: { usageKind: "partial" } });
    insertUsage("unreported", { meta: { usageReported: false } });
    insertUsage("missing-output", { tokens: { ...tokens, completion_tokens: undefined } });
    insertUsage("missing-cache-write-measurement", { tokens: { ...tokens, cache_creation_input_tokens: undefined } });
    insertUsage("inconsistent-row-count", { promptTokens: 120 });
    insertUsage("exclusive-cache-count", { tokens: { ...tokens, cached_tokens: 90, cache_creation_input_tokens: 20 } });
    insertUsage("inconsistent-long-write-count", { tokens: { ...tokens, cache_creation_1h_input_tokens: 10 } });
    insertUsage("exclusive-reasoning-count", { tokens: { ...tokens, reasoning_tokens: 51 } });
    insertUsage("missing-write-rate", { tokens: { ...tokens, cache_creation_input_tokens: 10 } });
    insertUsage("missing-long-write-rate", { tokens: { ...tokens, cache_creation_input_tokens: 10, cache_creation_1h_input_tokens: 10 } });
    insertUsage("unknown-service-tier", { meta: { serviceTier: "flex" } });
    insertUsage("unknown-resolved-model", { meta: { resolvedModel: "gpt-fixture-unpriced" } });
    insertDay(zeroDay());
    const before = { history: history(), daily: daily() };

    const result = runCli(["--apply"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Total: 0 rows, 0 tokens, $0.00");
    expect(result.stdout).toContain("1 budget settlements, 5 ineligible rows, 4 without proven positive pricing or eligible SQLite zero pricing, 6 with invalid metadata, tokens or dates");
    expect(history()).toEqual(before.history);
    expect(daily()).toEqual(before.daily);
    expect(existsSync(backupsDir)).toBe(false);
  });

  it("keeps a newer custom override from being applied or bypassed for historical usage", () => {
    catalog();
    db.prepare("INSERT INTO kv(scope, key, value) VALUES ('pricing', ?, ?)")
      .run(provider, JSON.stringify({ [model]: { ...basicRates, updatedAt: syncedAt } }));
    insertUsage("historical");
    insertDay(zeroDay());
    const before = history();

    const result = runCli(["--apply"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("1 without proven positive pricing");
    expect(history()).toEqual(before);
    expect(JSON.parse(daily()[0].data)).toEqual(zeroDay());
    expect(existsSync(backupsDir)).toBe(false);
  });

  it("validates date filters before opening or backing up the database", () => {
    const invalid = runCli(["--apply", "--db", path.join(dataDir, "missing.sqlite"), "--from", "2026-02-30"]);
    expect(invalid.status).toBe(1);
    expect(invalid.stderr).toContain("--from must be a real date in YYYY-MM-DD format");
    expect(existsSync(path.join(dataDir, "missing.sqlite"))).toBe(false);
    expect(existsSync(backupsDir)).toBe(false);
  });

  it("aborts before writes when the backup fails and rolls back history if daily updates fail", () => {
    catalog();
    insertUsage("history", { meta: { dailyPendingCostCounted: true } });
    const dayData = zeroDay();
    for (const counter of costCounters(dayData)) Object.assign(counter, { unknownCosts: 1, pendingCosts: 1 });
    insertDay(dayData);
    const before = { history: history(), daily: daily() };

    writeFileSync(backupsDir, "not a directory");
    const badBackup = runCli(["--apply"]);
    expect(badBackup.status).toBe(1);
    expect(badBackup.stderr).toContain("Repricing failed");
    expect(history()).toEqual(before.history);
    expect(daily()).toEqual(before.daily);

    rmSync(backupsDir);
    db.exec("CREATE TRIGGER reject_daily BEFORE UPDATE ON usageDaily BEGIN SELECT RAISE(ABORT, 'fixture write rejected'); END");
    const badUpdate = runCli(["--apply"]);
    expect(badUpdate.status).toBe(1);
    expect(badUpdate.stderr).toContain("fixture write rejected");
    expect(history()).toEqual(before.history);
    expect(daily()).toEqual(before.daily);
    expect(readdirSync(backupsDir)).toHaveLength(1);
  });
});

it("uses the stored calendar day, numeric source version and inclusive output for reasoning", () => {
  catalog("litellm", { openai: { [model]: { ...basicRates, version: "73" } } });
  insertUsage("inclusive", { tokens: { ...tokens, reasoning_tokens: 10 }, meta: { dailyDateKey: day } });
  insertDay(zeroDay());
  const result = runCli(["--apply"], { TZ: "UTC" });
  expect(result.status, result.stderr).toBe(0);
  expect(history()[0].cost).toBeCloseTo(0.0019, 12);
  expect(JSON.parse(history()[0].meta).pricing).toMatchObject({ source: "litellm", tariffVersion: 73, apiEquivalent: true });
});

it("uses schema 19 history over a stale mirror and never reopens a closed interval", () => {
  historyMigration.up(db);
  catalog();
  db.prepare("INSERT INTO tariffSourceState(source,lastCheckedAt,status) VALUES (?,?,?)").run("litellm", syncedAt, "ok");
  db.prepare(`INSERT INTO tariffVersions(source,provider,model,effectiveFrom,effectiveTo,syncedAt,rates)
    VALUES ('litellm','openai',?,?,?,?,?)`).run(model, validFrom, "2026-11-24T02:00:00.000Z", syncedAt,
    JSON.stringify({ input: 2, output: 4, cached: 1 }));
  insertUsage("covered");
  insertUsage("withdrawn", { timestamp: "2026-11-24T02:00:00Z" });
  insertDay(zeroDay());
  const result = runCli(["--apply"]);
  expect(result.status, result.stderr).toBe(0);
  expect(history()[0].cost).toBeCloseTo(expectedCost, 12);
  expect(JSON.parse(history()[0].meta).pricing).toMatchObject({ source: "litellm", tariffVersion: 1 });
  expect(history()[1].cost).toBe(0);
  expect(JSON.parse(daily()[0].data).cost).toBeCloseTo(expectedCost, 12);
});

it("previews and applies only proven source dates for captured requests with complete cache evidence", () => {
  historyMigration.up(db);
  const paid = "gpt-r16-explicit";
  const free = "gpt-r16-explicit-free";
  const observed = "gpt-r16-observed";
  const custom = "gpt-r16-custom";
  const outside = "gpt-r16-outside";
  const paidRates = { input: 4, output: 4, cached: 4 };
  db.prepare("INSERT INTO tariffSourceState(source,lastCheckedAt,status) VALUES (?,?,?)").run("litellm", syncedAt, "ok");
  const setRate = db.prepare(`INSERT INTO tariffVersions(source,provider,model,effectiveFrom,syncedAt,rates)
    VALUES ('litellm','openai',?,?,?,?) RETURNING version`);
  const proof = db.prepare("INSERT INTO kv VALUES ('tariffEffectiveFrom', ?, ?)");
  const start = "2026-11-24T01:00:00.000Z";
  for (const [product, rates, from, explicit] of [
    [paid, paidRates, start, true], [free, { input: 0, output: 0, cached: 0 }, start, true],
    [observed, paidRates, start, false], [outside, paidRates, syncedAt, true],
  ]) {
    const version = setRate.get(product, from, syncedAt, JSON.stringify(rates)).version;
    if (explicit) proof.run(String(version), JSON.stringify({ effectiveFrom: from, revision: version }));
  }
  db.prepare("INSERT INTO kv VALUES ('pricing', ?, ?)").run(provider,
    JSON.stringify({ [custom]: { input: 0, output: 0, cached: 0, updatedAt: start } }));
  const tracked = { dailyPendingCostCounted: true, dailyDateKey: day, pricingAt: start };
  const captured = { ...tracked, tariffBasis: "request-v1", tariffProofRevision: 0 };
  for (const product of [paid, free, observed, custom, outside]) insertUsage(product, {
    model: product, timestamp: "2026-11-24T00:59:59.750Z", meta: { ...captured, pricingModel: product },
  });
  insertUsage("missing-cache", { model: paid, tokens: { prompt_tokens: 100, completion_tokens: 50 }, meta: captured });
  insertUsage("legacy-custom-free", { model: custom, meta: tracked });
  const counters = zeroDay([paid, free, observed, custom, outside].map(model => ({ model })));
  for (const counter of costCounters(counters)) Object.assign(counter, { requests: 7, pendingCosts: 7, unknownCosts: 7 });
  insertDay(counters);
  const before = { history: history(), daily: daily() };
  for (const args of [[], ["--apply"]]) {
    const result = runCli(args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Total: 2 rows, 300 tokens, $0.0006000000000");
    if (!args.length) expect({ history: history(), daily: daily() }).toEqual(before);
  }
  const result = history();
  expect(result.slice(2)).toEqual(before.history.slice(2));
  expect(result[0].cost).toBe(0.0006);
  expect(JSON.parse(result[1].meta).costStatus).toBe("free");
  expect(JSON.parse(daily()[0].data)).toMatchObject({ cost: 0.0006, pendingCosts: 5, unknownCosts: 5 });
  const again = runCli(["--apply"]);
  expect(again.status, again.stderr).toBe(0);
  expect(again.stdout).toContain("Total: 0 rows");
  expect(history()).toEqual(result);
});

it("settles exact SQLite paid, free and zero rates at start and rolls them back together on failure", () => {
  historyMigration.up(db);
  db.prepare("INSERT INTO tariffSourceState(source,lastCheckedAt,status) VALUES (?,?,?)").run("models.dev", syncedAt, "ok");
  const start = "2026-11-24T00:59:00.000Z";
  const change = "2026-11-24T01:00:00.000Z";
  const finish = "2026-11-24T01:01:00.000Z";
  const setRate = db.prepare(`INSERT INTO tariffVersions(source,provider,model,effectiveFrom,effectiveTo,syncedAt,rates)
    VALUES ('models.dev','openrouter',?,?,?,?,?)`);
  const variants = {
    "vendor/route": { input: 1, output: 2 },
    "vendor/route:free": { input: 0, output: 0 },
    "vendor/route:zero": { input: 0, output: 2 },
  };
  const common = { provider: "openrouter", model: "requested", timestamp: finish };
  for (const [pricingModel, rates] of Object.entries(variants)) {
    setRate.run(pricingModel, validFrom, change, syncedAt, JSON.stringify(rates));
    setRate.run(pricingModel, change, null, syncedAt, JSON.stringify({ input: 9, output: 9 }));
    const usage = { prompt_tokens: 100, completion_tokens: pricingModel.endsWith(":zero") ? 0 : 10,
      cached_tokens: 0, cache_creation_input_tokens: 0 };
    insertUsage(pricingModel, { ...common, tokens: usage, meta: {
      pricingModel: pricingModel + "(high)", routedModel: pricingModel, pricingAt: start, resolvedModel: "other-product",
      dailyPendingCostCounted: true, dailyDateKey: day,
    } });
  }
  insertUsage("legacy-free", { ...common, timestamp: start,
    tokens: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 0, cache_creation_input_tokens: 0 },
    meta: { resolvedModel: "vendor/route:free" } });
  insertUsage("bad-start", { ...common, meta: { pricingModel: "vendor/route", pricingAt: null, dailyPendingCostCounted: true } });
  const counters = zeroDay([common]);
  for (const counter of costCounters(counters)) Object.assign(counter, { requests: 5, pendingCosts: 4, unknownCosts: 4 });
  insertDay(counters);
  const before = { history: history(), daily: daily() };

  const dry = runCli();
  expect(dry.status, dry.stderr).toBe(0);
  expect(dry.stdout).toContain("Total: 3 rows, 320 tokens, $0.0001200000000");
  expect({ history: history(), daily: daily() }).toEqual(before);
  expect(existsSync(backupsDir)).toBe(false);

  db.exec("CREATE TRIGGER reject_daily BEFORE UPDATE ON usageDaily BEGIN SELECT RAISE(ABORT, 'zero fixture rejected'); END");
  const failure = runCli(["--apply"]);
  expect(failure.status).toBe(1);
  expect(failure.stderr).toContain("zero fixture rejected");
  expect({ history: history(), daily: daily() }).toEqual(before);
  db.exec("DROP TRIGGER reject_daily");

  const applied = runCli(["--apply"]);
  expect(applied.status, applied.stderr).toBe(0);
  const rows = history();
  for (const [index, [costStatus, cost]] of Object.entries([["priced", 0.00012], ["free", 0], ["zero", 0]])) {
    expect(rows[index].cost).toBe(cost);
    expect(JSON.parse(rows[index].meta)).toMatchObject({
      costStatus, dailyPendingCostCounted: false, pricing: { tariffVersion: Number(index) * 2 + 1, validTo: change },
    });
  }
  expect(rows.slice(3)).toEqual(before.history.slice(3));
  for (const counter of costCounters(JSON.parse(daily()[0].data))) {
    expect(counter).toMatchObject({ requests: 5, cost: 0.00012, unknownCosts: 1, pendingCosts: 1 });
  }
  const after = { history: rows, daily: daily() };
  const retry = runCli(["--apply"]);
  expect(retry.status, retry.stderr).toBe(0);
  expect(retry.stdout).toContain("Total: 0 rows");
  expect({ history: history(), daily: daily() }).toEqual(after);
});

it("prefers a versioned custom tariff on either identity to the selected product's source tariff", () => {
  historyMigration.up(db);
  const provider = "openai";
  const routedModel = "gpt-qa-5";
  const pricingModel = routedModel + "(high)";
  const change = "2026-11-24T00:30:00.000Z";
  const finish = "2026-11-24T01:01:00.000Z";
  const fixture = { provider, model: pricingModel, timestamp: finish,
    tokens: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 0, cache_creation_input_tokens: 0 } };
  const putCustom = db.prepare("INSERT INTO kv(scope, key, value) VALUES ('pricingHistory', ?, ?)");
  putCustom.run(JSON.stringify([provider, routedModel]), JSON.stringify([{ at: updatedAt, rates: { input: 7, output: 7 } }]));
  putCustom.run(JSON.stringify([provider, pricingModel]), JSON.stringify([{ at: change, rates: { input: 3, output: 3 } }]));
  db.prepare("INSERT INTO kv VALUES ('pricing', ?, ?)").run(provider, JSON.stringify({
    [routedModel]: { input: 7, output: 7, updatedAt },
    [pricingModel]: { input: 3, output: 3, updatedAt: change },
  }));
  db.prepare("INSERT INTO tariffSourceState(source,lastCheckedAt,status) VALUES (?,?,?)").run("models.dev", syncedAt, "ok");
  db.prepare(`INSERT INTO tariffVersions(source,provider,model,effectiveFrom,syncedAt,rates)
    VALUES ('models.dev',?,?,?,?,?)`).run(provider, pricingModel, validFrom, syncedAt, JSON.stringify({ input: 1, output: 2 }));
  for (const [requestId, pricingAt] of [["routed-custom", "2026-11-24T00:00:00.000Z"], ["selected-custom", change]]) {
    insertUsage(requestId, { ...fixture, meta: { pricingModel, routedModel, pricingAt, dailyPendingCostCounted: true } });
  }
  const counters = zeroDay([fixture]);
  for (const counter of costCounters(counters)) Object.assign(counter, { requests: 2, pendingCosts: 2, unknownCosts: 2 });
  insertDay(counters);
  const result = runCli(["--apply"]);
  expect(result.status, result.stderr).toBe(0);
  expect(history().map(row => [row.cost, JSON.parse(row.meta).pricing.ref])).toEqual([
    [0.00077, `${provider}/${routedModel}`], [0.00033, `${provider}/${pricingModel}`],
  ]);
  expect(JSON.parse(daily()[0].data)).toMatchObject({ cost: expect.closeTo(0.0011, 12), pendingCosts: 0 });
});

it("settles both sides of a dated legacy edit and leaves undated edits and removals pending", () => {
  historyMigration.up(db);
  const ids = ["claude-qa@20261111", "lab/m@preset", "lab/task-1"];
  const setHistory = db.prepare("INSERT INTO kv VALUES ('pricingHistory', ?, ?)");
  const rate = (number, updatedAt) => ({ input: number, output: number, cached: number, updatedAt });
  const change = "2026-11-24T00:30:00.000Z";
  for (const id of ids) setHistory.run(JSON.stringify([provider, id]), JSON.stringify([{ at: updatedAt, rates: rate(7, updatedAt) }]));
  db.prepare("INSERT INTO kv VALUES ('pricing', ?, ?)").run(provider, JSON.stringify({
    [ids[0]]: rate(3, change), [ids[1]]: rate(3),
  }));
  const samples = [[ids[0], "2026-11-24T00:29:59.999Z"], [ids[0], change], [ids[1], change], [ids[2], change]];
  for (const [index, [id, pricingAt]] of samples.entries()) {
    insertUsage(`sample-${index}`, { meta: { pricingModel: id, pricingAt } });
  }
  insertDay(zeroDay());
  const result = runCli(["--apply"]);
  expect(result.status, result.stderr).toBe(0);
  expect(history().map(row => row.cost)).toEqual([0.00105, 0.00045, 0, 0]);
  for (const id of ids) expect(result.stdout).not.toContain(id);
});

it("uses an exact alias version when the target's rate changed after the alias was verified", () => {
  historyMigration.up(db);
  db.prepare("INSERT INTO tariffSourceState(source,lastCheckedAt,status) VALUES (?,?,?)").run("litellm", syncedAt, "ok");
  const setRate = db.prepare(`INSERT INTO tariffVersions(source,provider,model,effectiveFrom,syncedAt,rates)
    VALUES ('litellm','openai',?,?,?,?)`);
  const target = "gpt-qa-alias-target";
  setRate.run(model, "2026-11-21T00:00:00.000Z", syncedAt,
    JSON.stringify({ input: 2, output: 4, cached: 1, aliasOf: target }));
  setRate.run(target, "2026-11-23T00:00:00.000Z", syncedAt, JSON.stringify({ input: 8, output: 16, cached: 4 }));
  insertUsage("detached-alias", { meta: { pricingModel: model, pricingAt: "2026-11-24T00:59:00.000Z" } });
  insertDay(zeroDay());
  const result = runCli(["--apply"]);
  expect(result.status, result.stderr).toBe(0);
  expect(history()[0].cost).toBe(expectedCost);
  expect(JSON.parse(history()[0].meta).pricing).toMatchObject({ tariffVersion: 1, ref: `openai/${model}` });
});
