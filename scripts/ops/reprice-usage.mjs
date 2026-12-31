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
import { SUBSCRIPTION_PROVIDERS } from "../../open-sse/providers/catalogPricing.js";
import { createUsageTariffResolver } from "../../open-sse/providers/usageTariff.js";
import { configuredDataDir, defaultDataDir } from "../../src/lib/dataDirPath.js";
import { parseJson } from "../../src/lib/db/helpers/jsonCol.js";
import {
  REQUEST_TARIFF_BASIS, VERSION_AT, priceMeasuredUsage, resolveCustomUsageTariff, resolveHistoricalTariff,
  selectUsageTariff, usagePricingBasis,
} from "../../src/lib/db/repos/usagePricing.js";
import { findTariffAtSync } from "../../src/lib/db/repos/tariffHistoryRepo.js";
import { getLocalDateKey, settleDailyUsageCost } from "../../src/lib/db/helpers/usageDaily.js";
import { publicText } from "../../src/lib/usage/reportFields.js";

const USAGE = "Usage: node scripts/ops/reprice-usage.mjs [--apply] [--db <path>] [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--provider <id>]";
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const PRICED_SOURCES = new Set(["user", "models.dev", "litellm"]);
const isObject = value => value && typeof value === "object" && !Array.isArray(value);
const isCount = value => Number.isSafeInteger(value) && value >= 0;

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
  return pricing?.settled === true || (pricing?.source === "user" && DATE_KEY.test(pricing.version));
}

function timestamp(value) {
  if (typeof value !== "string" || (!DATE_KEY.test(value) && !ISO_TIME.test(value))) return NaN;
  const day = value.slice(0, 10);
  const midnight = new Date(day);
  if (!Number.isFinite(+midnight) || !midnight.toISOString().startsWith(day)) return NaN;
  return Date.parse(value);
}

function tariffCovers(pricing, at) {
  if (!PRICED_SOURCES.has(pricing.source)) return false;
  const from = timestamp(pricing.validFrom);
  // A sync date alone says nothing about when the price took effect.
  return Number.isFinite(from) && from <= at && (pricing.validTo == null || at < timestamp(pricing.validTo));
}

function measuredTokens(row) {
  const tokens = parseJson(row.tokens);
  if (!isObject(tokens) || tokens.estimated) return null;
  const { prompt_tokens: input, completion_tokens: output, cached_tokens: cached,
    cache_creation_input_tokens: writes, cache_creation_1h_input_tokens: oneHour = 0,
    reasoning_tokens: reasoning = 0 } = tokens;
  if (![input, output, cached, writes, oneHour, reasoning].every(isCount) || !isCount(input + output) ||
      input !== row.promptTokens || output !== row.completionTokens ||
      cached > input - writes || oneHour > writes || reasoning > output ||
      (Object.hasOwn(tokens, "total_tokens") && tokens.total_tokens !== input + output) ||
      (Object.hasOwn(tokens, "cache_read_input_tokens") && tokens.cache_read_input_tokens !== cached)) return null;
  return tokens;
}

function reprice(db, args, maxId, resolveTariff, repricedAt) {
  const rows = db.prepare(`SELECT id, timestamp, provider, model, connectionId, apiKey, endpoint,
    promptTokens, completionTokens, tokens, meta FROM usageHistory
    WHERE id <= ? AND cost = 0 AND (promptTokens + completionTokens > 0
      OR CASE WHEN json_valid(meta) THEN json_type(meta, '$.dailyPendingCostCounted') = 'true' END)
    ${args.provider ? "AND provider = ?" : ""}
    ORDER BY id`).all(...(args.provider ? [maxId, args.provider] : [maxId]));

  const overrides = new Map(db.prepare("SELECT key, value FROM kv WHERE scope = 'pricing'").all()
    .map(row => [row.key, parseJson(row.value)]));
  // Schema 19 retains closed intervals that are no longer in either file.
  // Never let an out-of-date mirror reopen an interval or fill a gap.
  const hasHistory = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='tariffVersions'").get()
    && db.prepare("SELECT 1 FROM tariffVersions LIMIT 1").get();
  const atTime = hasHistory && db.prepare(VERSION_AT);
  const adapter = {
    all: (sql, params) => db.prepare(sql).all(...params),
    get: (sql, params) => (sql === VERSION_AT ? atTime : db.prepare(sql)).get(...params),
  };
  const tariffs = new Map();
  const getDay = db.prepare("SELECT data FROM usageDaily WHERE dateKey = ?");
  const updateHistory = repricedAt && db.prepare("UPDATE usageHistory SET cost = ?, meta = ? WHERE id = ? AND cost = 0");
  const days = new Map();
  const dirtyDays = new Set();
  const summary = {
    groups: new Map(), rows: 0, tokens: 0, cost: 0,
    settled: 0, ineligible: 0, unpriced: 0, invalid: 0, missingDays: 0, missingCounters: 0,
  };

  for (const row of rows) {
    const reportedAt = timestamp(row.timestamp);
    if (!Number.isFinite(reportedAt)) {
      summary.invalid++;
      continue;
    }
    const meta = parseJson(row.meta, row.meta == null ? {} : null);
    if (!isObject(meta)) {
      summary.invalid++;
      continue;
    }
    const dayKey = meta.dailyDateKey ?? getLocalDateKey(new Date(reportedAt));
    if (typeof dayKey !== "string" || !DATE_KEY.test(dayKey)) {
      summary.invalid++;
      continue;
    }
    if ((args.from && dayKey < args.from) || (args.to && dayKey > args.to)) continue;
    if (isBudgetSettlement(meta.pricing)) {
      summary.settled++;
      continue;
    }

    if (meta.costStatus !== "pending" || meta.usageKind !== "reported" || meta.usageReported !== true ||
        meta.pricing?.source === "user" || meta.pricing?.kind === "custom" || meta.pricing?.repricedAt) {
      summary.ineligible++;
      continue;
    }
    const measured = measuredTokens(row);
    const basis = usagePricingBasis(row, meta, meta.resolvedModel);
    const serviceTier = meta.serviceTier ?? undefined;
    if (!measured || !basis.valid || (serviceTier !== undefined && (typeof serviceTier !== "string" || !serviceTier.trim()))) {
      summary.invalid++;
      continue;
    }

    const captured = meta.tariffBasis === REQUEST_TARIFF_BASIS;
    const options = { at: basis.at, serviceTier, customTime: "pending", excludeCustom: captured,
      explicitSourceOnly: captured, tariffProofRevision: meta.tariffProofRevision };
    const pricedAt = timestamp(basis.at);
    const customFor = product => resolveCustomUsageTariff(adapter, row.provider, product, overrides.get(row.provider), options);
    const sourceFor = product => {
      if (hasHistory) return resolveHistoricalTariff(adapter, row.provider, product, options, findTariffAtSync);
      if (captured) return null;
      const tariffKey = JSON.stringify([row.provider, product, serviceTier]);
      if (!tariffs.has(tariffKey)) {
        tariffs.set(tariffKey, resolveTariff(row.provider, product, null, { serviceTier }));
      }
      const mirror = tariffs.get(tariffKey);
      return tariffCovers(mirror.pricing, pricedAt) ? mirror : null;
    };
    const tariff = selectUsageTariff(basis.model, basis.routedModel, customFor, sourceFor);
    if (!tariff) {
      summary.unpriced++;
      continue;
    }
    const { cost, costStatus, pricing: selectedPricing } = priceMeasuredUsage(measured, tariff, serviceTier);
    const countedPending = meta.dailyPendingCostCounted === true;
    const provenZero = countedPending && tariff.exactProduct && Number.isSafeInteger(tariff.pricing.tariffVersion) &&
      (costStatus === "free" || costStatus === "zero");
    if (costStatus !== "priced" && !provenZero) {
      summary.unpriced++;
      continue;
    }

    if (!days.has(dayKey)) days.set(dayKey, parseJson(getDay.get(dayKey)?.data));
    const day = days.get(dayKey);
    if (!isObject(day)) {
      summary.missingDays++;
      continue;
    }
    // History can gain an endpoint via deduplication after daily attribution.
    const entry = Object.hasOwn(meta, "dailyEndpoint") ? { ...row, endpoint: meta.dailyEndpoint } : row;
    const missing = settleDailyUsageCost(day, entry, cost, countedPending);
    if (missing) {
      summary.missingCounters += missing;
      continue;
    }

    const tokens = row.promptTokens + row.completionTokens;
    const groupKey = JSON.stringify([dayKey, row.provider]);
    if (!summary.groups.has(groupKey)) {
      summary.groups.set(groupKey, { day: dayKey, provider: publicText(row.provider) ?? "Unknown", rows: 0, tokens: 0, cost: 0 });
    }
    for (const totals of [summary, summary.groups.get(groupKey)]) {
      totals.rows++;
      totals.tokens += tokens;
      totals.cost += cost;
    }

    if (updateHistory) {
      const pricing = {
        ...selectedPricing,
        ...(SUBSCRIPTION_PROVIDERS.has(row.provider) && { apiEquivalent: true }),
        ...(/^\d{1,15}$/.test(tariff.pricing.version) && { tariffVersion: Number(tariff.pricing.version) }),
        repricedAt, repricedFrom: meta.pricing ?? null,
      };
      const { changes } = updateHistory.run(cost, JSON.stringify({
        ...meta, costStatus, pricing, ...(countedPending && { dailyPendingCostCounted: false }),
      }), row.id);
      if (changes !== 1) throw new Error("Could not update eligible usage history row");
    }

    dirtyDays.add(dayKey);
  }

  if (repricedAt && dirtyDays.size) {
    const updateDaily = db.prepare("UPDATE usageDaily SET data = ? WHERE dateKey = ?");
    for (const key of dirtyDays) {
      const { changes } = updateDaily.run(JSON.stringify(days.get(key)), key);
      if (changes !== 1) throw new Error("Could not update usage daily totals");
    }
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
  console.log(`Skipped: ${summary.settled} budget settlements, ${summary.ineligible} ineligible rows, ${summary.unpriced} without proven positive pricing or eligible SQLite zero pricing, ${summary.invalid} with invalid metadata, tokens or dates.`);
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
  const { getCatalogPricing } = createCatalogPricingReader(
    path.join(catalogDir, "model-pricing.json"), path.join(catalogDir, "litellm-pricing.json"),
  );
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
    // Re-read within the write transaction, honoring any concurrent updates or
    // deletes. Leave rows appended after the first scan for a subsequent run.
    const summary = transaction(db, "BEGIN IMMEDIATE", () => {
      // VACUUM INTO requires its own connection while the writer lock holds
      // the exact database state that the transaction is about to change.
      const source = new DatabaseSync(dbPath, { readOnly: true });
      try {
        console.log(`Backup: ${backupDatabase(source, dbPath)}`);
      } catch (error) {
        throw new Error(`Could not create backup: ${error.message}`, { cause: error });
      } finally {
        source.close();
      }
      return reprice(db, args, scan.maxId, resolveTariff, new Date().toISOString());
    });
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
