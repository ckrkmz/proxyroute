import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import initial from "../../src/lib/db/migrations/001-initial.js";

const script = fileURLToPath(new URL("../../scripts/ops/reprice-usage.mjs", import.meta.url));
const timestamp = "2026-11-24T01:00:00Z";
const day = "2026-11-23"; // The server is in America/Los_Angeles.
const provider = "codex";
const model = "gpt-6.2-astra";
const connectionId = "fixture-connection-123456789";
const apiKey = "fixture-key-fingerprint-123456789";
const endpoint = "/v1/chat/completions";
const updatedAt = "2026-12-01T12:00:00.000Z";
const oldPricing = { source: "default", version: "2026-11-23", matched: false };
const settledPricing = { source: "user", version: "2026-11-23" };
const tokens = { prompt_tokens: 100, completion_tokens: 50, cached_tokens: 20 };
const expectedCost = 0.00038; // 80×2 + 20×1 + 50×4 USD per million
const otherTables = ["_meta", "budgetReservations", "apiKeys", "requestDetails", "auditLog"];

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
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

function runCli(args = [], env = {}) {
  return spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, DATA_DIR: dataDir, TZ: "America/Los_Angeles", ...env },
  });
}

function insertUsage(requestId, options = {}) {
  const row = { timestamp, provider, model, connectionId, apiKey, endpoint, tokens, cost: 0, pricing: oldPricing, ...options };
  db.prepare(`INSERT INTO usageHistory(requestId, timestamp, provider, model, connectionId, apiKey, endpoint,
              promptTokens, completionTokens, tokens, cost, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(requestId, row.timestamp, row.provider, row.model, row.connectionId, row.apiKey, row.endpoint,
      row.tokens.prompt_tokens, row.tokens.completion_tokens, JSON.stringify(row.tokens), row.cost,
      JSON.stringify({ usageReported: true, pricing: row.pricing }));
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

function catalog() {
  writeFileSync(path.join(dataDir, "model-pricing.json"), JSON.stringify({
    v: 1, syncedAt: "2026-12-03T00:00:00Z",
    providers: { openai: { [model]: { input: 10, output: 20, cached: 5 } } },
  }));
}

function seedOverride() {
  db.prepare("INSERT INTO kv(scope, key, value) VALUES ('pricing', ?, ?)")
    .run(provider, JSON.stringify({ [model]: { input: 2, output: 4, cached: 1, updatedAt } }));
}

describe("reprice historical zero-cost usage", () => {
  it("previews and applies only the eligible row, preserves counters and takes a private backup", () => {
    catalog();
    seedOverride();
    insertUsage("historical");
    insertUsage("already-priced", { cost: 1.25 });
    insertUsage("settled", { pricing: settledPricing });
    insertUsage("no-tokens", { tokens: { prompt_tokens: 0, completion_tokens: 0 } });
    const counter = { requests: 4, promptTokens: 300, completionTokens: 150, cachedTokens: 60, cost: 1.25 };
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
      usageReported: true,
      pricing: { source: "user", updatedAt, repricedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/), repricedFrom: oldPricing },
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

  it("filters inclusive local dates and provider, reports missing daily data and uses the live catalog", () => {
    catalog();
    insertUsage("local-midnight", { connectionId: null, apiKey: null, endpoint: null, pricing: null });
    insertUsage("next-local-day", { timestamp: "2026-11-24T08:00:00Z" });
    insertUsage("other-provider", { provider: "openai" });
    insertUsage("no-daily", { timestamp: "2026-11-23T01:00:00Z" });
    insertDay({
      cost: 0,
      byApiKey: { [`local-no-key|${model}|${provider}`]: { cost: 0 } },
      byEndpoint: { [`Unknown|${model}|${provider}`]: { cost: 0 } },
    });

    const result = runCli(["--apply", "--db", dbPath, "--from", "2026-11-22", "--to", day, "--provider", provider], { DATA_DIR: "" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("Total: 2 rows, 300 tokens");
    expect(result.stdout).toContain("1 entries without a usable daily row, 2 missing or invalid cost counters");
    const [local, next, other, missing] = history();
    expect(local.cost).toBeCloseTo(0.0019, 12);
    expect(missing.cost).toBeCloseTo(local.cost, 12);
    expect(next.cost).toBe(0);
    expect(other.cost).toBe(0);
    expect(JSON.parse(local.meta).pricing).toMatchObject({
      source: "models.dev", version: "2026-12-03", ref: `openai/${model}`, kind: "vendor", repricedFrom: null,
    });
    expect(daily()).toHaveLength(1);
    const actual = JSON.parse(daily()[0].data);
    expect(actual).toEqual({
      cost: local.cost,
      byApiKey: { [`local-no-key|${model}|${provider}`]: { cost: local.cost } },
      byEndpoint: { [`Unknown|${model}|${provider}`]: { cost: local.cost } },
    });
  });

  it("falls back to the bundled catalog and built-in table and skips free or unrecognized models", () => {
    catalog();
    insertUsage("snapshot", { model: "gpt-6.2-sol" });
    insertUsage("built-in", { provider: "tokenrouter", model: "kling-3.0-turbo" });
    insertUsage("free", { provider: "cline", model: "cline-free/fixture" });
    insertUsage("unpriced", { model: "nonexistent-fixture-model" });

    const result = runCli(["--apply"]);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain("2 without positive pricing");
    const [snapshot, builtIn, free, unpriced] = history();
    expect(JSON.parse(snapshot.meta).pricing.source).toBe("snapshot");
    expect(snapshot.cost).toBeCloseTo(0.000662, 12);
    expect(JSON.parse(builtIn.meta).pricing.source).toBe("default");
    expect(builtIn.cost).toBeCloseTo(0.000315, 12);
    expect(free.cost).toBe(0);
    expect(unpriced.cost).toBe(0);
  });

  it("aborts before writes when the backup fails and rolls back history if daily updates fail", () => {
    insertUsage("history");
    insertDay({ cost: 0 });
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
