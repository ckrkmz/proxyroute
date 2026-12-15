#!/usr/bin/env node
// One-off maintenance tool. Run from a source checkout with Node >= 22.5
// (use --experimental-sqlite before Node 22.13 and
// --experimental-detect-module before Node 22.7). No npm install is needed.
// Run with the same TZ as the server: usageDaily keys are local calendar dates.
// --from and --to are inclusive in that timezone.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createCatalogPricingReader } from "../../open-sse/providers/catalogPricingReader.js";
import { calculateCostFromTokens } from "../../open-sse/providers/pricing.js";
import { createUsageTariffResolver } from "../../open-sse/providers/usageTariff.js";
import { configuredDataDir, defaultDataDir } from "../../src/lib/dataDirPath.js";
import { parseJson } from "../../src/lib/db/helpers/jsonCol.js";
import { getLocalDateKey, usageDailyKeys } from "../../src/lib/db/helpers/usageDaily.js";

const USAGE = "Usage: node scripts/ops/reprice-usage.mjs [--apply] [--db <path>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--provider <id>]";
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const isObject = value => value && typeof value === "object" && !Array.isArray(value);

function parseOptions() {
  const { values: args } = parseArgs({ options: {
    apply: { type: "boolean" },
    db: { type: "string" },
    from: { type: "string" },
    to: { type: "string" },
    provider: { type: "string" },
    help: { type: "boolean" },
  } });
  for (const name of ["from", "to"]) {
    const value = args[name];
    if (value === undefined) continue;
    const date = new Date(value);
    if (!DATE_KEY.test(value) || !Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value) {
      throw new Error(`--${name} must be a real date in YYYY-MM-DD format`);
    }
  }
  if (args.from && args.to && args.from > args.to) throw new Error("--from must be on or before --to");
  if (args.db === "" || args.provider === "") throw new Error("--db and --provider require nonempty values");
  return args;
}

function transaction(db, begin, run) {
  db.exec(begin);
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* SQLite may have rolled back already. */ }
    throw error;
  }
}

function backupDatabase(db, dbPath) {
  const dir = path.join(path.dirname(dbPath), "backups");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replaceAll(":", "-");
  const backup = path.join(dir, `pre-reprice-${stamp}.sqlite`);
  // Reserve an empty file with private permissions; VACUUM INTO accepts it.
  fs.closeSync(fs.openSync(backup, "wx", 0o600));
  try {
    db.prepare("VACUUM INTO ?").run(backup);
    fs.chmodSync(backup, 0o600);
    return backup;
  } catch (error) {
    fs.rmSync(backup, { force: true });
    throw error;
  }
}

function isBudgetSettlement(pricing) {
  // Budget inference stores its policy tariff date in version. User overrides
  // instead use updatedAt or version "legacy".
  return pricing?.source === "user" && DATE_KEY.test(pricing.version);
}

function incrementCost(counter, delta) {
  if (!Number.isFinite(counter?.cost)) return false;
  counter.cost += delta;
  return true;
}

function reprice(db, args, maxId, resolveTariff, repricedAt) {
  const rows = db.prepare(`SELECT id, timestamp, provider, model, connectionId, apiKey, endpoint,
    promptTokens, completionTokens, tokens, meta FROM usageHistory
    WHERE id <= ? AND cost = 0 AND promptTokens + completionTokens > 0
    ${args.provider ? "AND provider = ?" : ""}
    ORDER BY id`).all(...(args.provider ? [maxId, args.provider] : [maxId]));

  const overrides = new Map(db.prepare("SELECT key, value FROM kv WHERE scope = 'pricing'").all()
    .map(row => [row.key, parseJson(row.value)]));
  const tariffs = new Map();
  const getDay = db.prepare("SELECT data FROM usageDaily WHERE dateKey = ?");
  const updateHistory = repricedAt && db.prepare("UPDATE usageHistory SET cost = ?, meta = ? WHERE id = ? AND cost = 0");
  const days = new Map();
  const dirtyDays = new Set();
  const summary = {
    groups: new Map(), rows: 0, tokens: 0, cost: 0,
    settled: 0, unpriced: 0, invalid: 0, missingDays: 0, missingCounters: 0,
  };

  for (const row of rows) {
    const date = new Date(row.timestamp);
    if (!Number.isFinite(+date)) {
      summary.invalid++;
      continue;
    }
    const dayKey = getLocalDateKey(date);
    if ((args.from && dayKey < args.from) || (args.to && dayKey > args.to)) continue;

    const meta = parseJson(row.meta, row.meta == null ? {} : null);
    if (!isObject(meta)) {
      summary.invalid++;
      continue;
    }
    if (isBudgetSettlement(meta.pricing)) {
      summary.settled++;
      continue;
    }

    const tariffKey = JSON.stringify([row.provider, row.model]);
    if (!tariffs.has(tariffKey)) {
      tariffs.set(tariffKey, resolveTariff(row.provider, row.model, overrides.get(row.provider)));
    }
    const tariff = tariffs.get(tariffKey);
    const cost = calculateCostFromTokens(parseJson(row.tokens), tariff.rates);
    if (!(cost > 0) || !Number.isFinite(cost)) {
      summary.unpriced++;
      continue;
    }

    const tokens = row.promptTokens + row.completionTokens;
    const groupKey = JSON.stringify([dayKey, row.provider]);
    if (!summary.groups.has(groupKey)) {
      summary.groups.set(groupKey, { day: dayKey, provider: row.provider, rows: 0, tokens: 0, cost: 0 });
    }
    for (const entry of [summary, summary.groups.get(groupKey)]) {
      entry.rows++;
      entry.tokens += tokens;
      entry.cost += cost;
    }

    if (updateHistory) {
      const pricing = { ...tariff.pricing, repricedAt, repricedFrom: meta.pricing ?? null };
      updateHistory.run(cost, JSON.stringify({ ...meta, pricing }), row.id);
    }

    if (!days.has(dayKey)) days.set(dayKey, parseJson(getDay.get(dayKey)?.data));
    const day = days.get(dayKey);
    if (!isObject(day)) {
      summary.missingDays++;
      continue;
    }
    const counters = [day];
    for (const [bucket, key] of Object.entries(usageDailyKeys(row))) {
      if (key != null && key !== "") {
        const entries = day[bucket];
        counters.push(entries && Object.hasOwn(entries, key) ? entries[key] : null);
      }
    }
    for (const counter of counters) {
      if (incrementCost(counter, cost)) dirtyDays.add(dayKey);
      else summary.missingCounters++;
    }
  }

  if (repricedAt && dirtyDays.size) {
    const updateDaily = db.prepare("UPDATE usageDaily SET data = ? WHERE dateKey = ?");
    for (const key of dirtyDays) updateDaily.run(JSON.stringify(days.get(key)), key);
  }
  return summary;
}

function dollars(cost) {
  return cost === 0 ? "0.00" : cost.toPrecision(10);
}

function report(summary) {
  const groups = [...summary.groups.values()]
    .sort((a, b) => a.day.localeCompare(b.day) || a.provider.localeCompare(b.provider))
    .map(({ day, provider, rows, tokens, cost }) => ({ day, provider, rows, tokens, "USD to add": dollars(cost) }));
  if (groups.length) console.table(groups);
  console.log(`Total: ${summary.rows} rows, ${summary.tokens} tokens, $${dollars(summary.cost)}`);
  console.log(`Skipped: ${summary.settled} budget settlements, ${summary.unpriced} without positive pricing, ${summary.invalid} with invalid metadata or dates.`);
  console.log(`Daily skips: ${summary.missingDays} entries without a usable daily row, ${summary.missingCounters} missing or invalid cost counters.`);
}

async function main() {
  const args = parseOptions();
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const dataDir = configuredDataDir();
  const dbPath = path.resolve(args.db ?? path.join(dataDir ?? defaultDataDir(), "db", "data.sqlite"));
  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) throw new Error(`Database file not found: ${dbPath}`);
  const dbDir = path.dirname(dbPath);
  const catalogDir = dataDir ?? (path.basename(dbDir) === "db" ? path.dirname(dbDir) : dbDir);
  const { getCatalogPricing } = createCatalogPricingReader(path.join(catalogDir, "model-pricing.json"));
  const resolveTariff = createUsageTariffResolver(getCatalogPricing);

  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(dbPath, { readOnly: !args.apply });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    // Older builds of node:sqlite do not support the readOnly option.
    if (!args.apply) db.exec("PRAGMA query_only = ON");
    console.log(`${args.apply ? "APPLY" : "DRY RUN"} | TZ: ${Intl.DateTimeFormat().resolvedOptions().timeZone}`);
    const scan = transaction(db, "BEGIN", () => {
      const { maxId } = db.prepare("SELECT COALESCE(max(id), 0) AS maxId FROM usageHistory").get();
      return { maxId, summary: reprice(db, args, maxId, resolveTariff) };
    });
    if (!args.apply || !scan.summary.rows) {
      report(scan.summary);
      return;
    }
    let backup;
    try { backup = backupDatabase(db, dbPath); }
    catch (error) { throw new Error(`Could not create backup: ${error.message}`, { cause: error }); }
    console.log(`Backup: ${backup}`);
    // Re-read within the write transaction, honoring any concurrent updates or
    // deletes. Leave rows appended after the first scan for a subsequent run.
    const summary = transaction(db, "BEGIN IMMEDIATE", () => reprice(db, args, scan.maxId, resolveTariff, new Date().toISOString()));
    report(summary);
  } finally {
    db.close();
  }
}

try {
  await main();
} catch (error) {
  if (error.code === "ERR_UNKNOWN_BUILTIN_MODULE") {
    console.error("Repricing requires Node >= 22.5 with node:sqlite (pass --experimental-sqlite before Node 22.13).");
  } else {
    console.error(`Repricing failed: ${error.message}`);
  }
  process.exitCode = 1;
}
