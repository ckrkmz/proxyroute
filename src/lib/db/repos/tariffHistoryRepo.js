import { EXPLICIT_TARIFF_DATES, TARIFF_PROOF_REVISION, VERSION_AT, tariffProofRevision } from "./usagePricing.js";
import { parseJson } from "../helpers/jsonCol.js";
import { compatibleAlias } from "../../../../open-sse/providers/catalogPricing.js";
import { hasBaseRates, hasTokenUnit, isRate, RATE_NAMES } from "../../../../open-sse/providers/pricingRates.js";

// The maintenance CLI supplies its own SQLite connection to synchronous reads.
const getAdapter = async () => (await import("../driver.js")).getAdapter();

const SOURCES = new Set(["litellm", "models.dev"]);
const ERROR_CODES = new Set(["timeout", "network", "http", "invalid-data", "parse", "validation", "storage"]);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const NUMERIC_FIELDS = new Set(Object.keys(RATE_NAMES));

// Both reads use the membership primary key and the effective-date index.
const CURRENT_VERSION = `
  SELECT version FROM tariffVersions
  WHERE source = current.source AND provider = current.provider AND model = current.model
    AND effectiveFrom <= ? AND (effectiveTo IS NULL OR effectiveTo > ?)
  ORDER BY effectiveFrom DESC, version DESC LIMIT 1
`;

function checkSource(source) {
  if (!SOURCES.has(source)) throw new TypeError("Invalid tariff source");
}

function isoTime(value, field, allowDate = false) {
  if (typeof value === "string" && (ISO_TIME.test(value) || (allowDate && ISO_DATE.test(value)))) {
    const date = value.slice(0, 10);
    const midnight = new Date(date);
    const time = new Date(value);
    if (Number.isFinite(midnight.getTime()) && midnight.toISOString().startsWith(date)
        && Number.isFinite(time.getTime()) && time.toISOString().length === 24) {
      return time.toISOString();
    }
  }
  throw new TypeError(`Invalid tariff ${field}`);
}

function identifier(value) {
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

function metadata(value, field, maxLength) {
  if (value == null) return null;
  if (typeof value !== "string" || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new TypeError(`Invalid tariff ${field}`);
  }
  return value;
}

function plainObject(value) {
  if (!value || typeof value !== "object") return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

// Canonicalize object keys so an upstream field reorder never creates a revision.
// Keep array order since the pricing resolver can use it to interpret tiers.
function canonicalRateValue(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) return value;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return Array.from(value, canonicalRateValue);
  if (plainObject(value)) {
    return Object.fromEntries(Object.keys(value).sort().map(key => {
      const field = value[key];
      if (NUMERIC_FIELDS.has(key) && !isRate(field)) throw new TypeError("Invalid tariff rate value");
      return [key, canonicalRateValue(field)];
    }));
  }
  throw new TypeError("Invalid tariff rate value");
}

export function tariffRatesEqual(left, right) {
  try {
    return JSON.stringify(canonicalRateValue(left)) === JSON.stringify(canonicalRateValue(right));
  } catch {
    return false;
  }
}

function snapshotRows(providers, effectiveFrom) {
  if (!plainObject(providers)) throw new TypeError("Invalid tariff providers");
  const rows = [];
  for (const [provider, models] of Object.entries(providers)) {
    if (!identifier(provider) || !plainObject(models)) throw new TypeError("Invalid tariff provider");
    for (const [model, row] of Object.entries(models)) {
      if (!identifier(model) || !plainObject(row)) throw new TypeError("Invalid tariff model");
      const { effectiveFrom: rowDate, ...fields } = row;
      const rates = Object.hasOwn(fields, "rates") ? fields.rates : fields;
      if (!plainObject(rates) || !hasBaseRates(rates) || !hasTokenUnit(rates, "usd_per_million_tokens")) {
        throw new TypeError("Tariff rates require numeric USD input and output per million tokens");
      }
      rows.push({
        provider, model,
        effectiveFrom: rowDate === undefined ? effectiveFrom : isoTime(rowDate, "effectiveFrom", true),
        rates: JSON.stringify(canonicalRateValue(rates)),
      });
    }
  }
  if (!rows.length) throw new TypeError("Empty tariff snapshot");
  return rows;
}

const syncKey = source => `tariffCatalogSync:${source}`;

function sourceState(db, source) {
  const row = db.get(`
    SELECT state.*, meta.value AS catalogSync FROM tariffSourceState AS state
    LEFT JOIN _meta AS meta ON meta.key = ?
    WHERE state.source = ?
  `, [syncKey(source), source]);
  if (!row) return null;
  const { catalogSync, ...state } = row;
  const { coverageLoss, partialPayload } = parseJson(catalogSync, {}) ?? {};
  if (coverageLoss) state.coverageLoss = coverageLoss;
  if (partialPayload) state.partialPayload = partialPayload;
  return state;
}

function saveCatalogSync(db, source, value) {
  db.run("INSERT OR REPLACE INTO _meta(key, value) VALUES (?, ?)", [syncKey(source), JSON.stringify(value)]);
}

function unpack(row) {
  return row ? { ...row, rates: JSON.parse(row.rates) } : null;
}

function recordExplicitDate(db, version, date) {
  if (tariffProofRevision(db, { version, effectiveFrom: date })) return;
  const { value } = db.get(`
    INSERT INTO _meta(key, value) VALUES (?, '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1
    RETURNING value
  `, [TARIFF_PROOF_REVISION]);
  db.run("INSERT OR REPLACE INTO kv(scope, key, value) VALUES (?, ?, ?)",
    [EXPLICIT_TARIFF_DATES, String(version), JSON.stringify({ effectiveFrom: date, revision: Number(value) })]);
}

/**
 * Save a validated source snapshot in USD per million tokens. A row can specify
 * effectiveFrom alongside its rates or wrap the rates in a rates property.
 * An omitted date uses the later of checkedAt and syncedAt for changed prices.
 * A partial download includes retained rows in its membership, with their
 * existing SQLite intervals left intact.
 */
export async function saveTariffSnapshot({
  source, checkedAt, syncedAt, etag, contentHash, providers, effectiveFrom, coverageLoss, retained = [],
}) {
  checkSource(source);
  const checked = isoTime(checkedAt, "checkedAt");
  const synced = isoTime(syncedAt, "syncedAt");
  const tag = metadata(etag, "etag", 1024);
  const hash = metadata(contentHash, "contentHash", 256);
  const date = effectiveFrom === undefined ? null : isoTime(effectiveFrom, "effectiveFrom", true);
  const observed = checked > synced ? checked : synced;
  const rows = snapshotRows(providers, date);
  const retainedKeys = new Set(retained.map(([provider, model]) => `${provider}\0${model}`));
  const db = await getAdapter();

  return db.transaction(() => {
    // Acquire the SQLite writer lock before reading any state. A deferred
    // read-then-write transaction can fail to upgrade under WAL contention.
    const accepted = db.run(`
      INSERT INTO tariffSourceState(source, lastCheckedAt, lastVerifiedAt, lastSyncedAt, etag, contentHash, status)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        lastCheckedAt = excluded.lastCheckedAt,
        lastVerifiedAt = COALESCE(excluded.lastVerifiedAt, tariffSourceState.lastVerifiedAt),
        lastSyncedAt = CASE WHEN excluded.status = 'ok' THEN excluded.lastSyncedAt
          ELSE COALESCE(tariffSourceState.lastSyncedAt, excluded.lastSyncedAt) END,
        etag = CASE WHEN excluded.status = 'ok' THEN excluded.etag ELSE tariffSourceState.etag END,
        contentHash = CASE WHEN excluded.status = 'ok' THEN excluded.contentHash ELSE tariffSourceState.contentHash END,
        status = excluded.status, lastError = NULL
      WHERE excluded.lastCheckedAt > tariffSourceState.lastCheckedAt
        AND (tariffSourceState.lastSyncedAt IS NULL OR excluded.lastSyncedAt >= tariffSourceState.lastSyncedAt)
    `, [source, checked, coverageLoss ? null : checked, synced, coverageLoss ? null : tag,
      coverageLoss ? null : hash, coverageLoss ? "degraded" : "ok"]);
    if (!accepted.changes) return { applied: false, versionsAdded: 0, state: sourceState(db, source) };

    const existing = new Map(db.all("SELECT provider, model FROM tariffCurrent WHERE source = ?", [source])
      .map(({ provider, model }) => [`${provider}\0${model}`, { provider, model }]));
    let versionsAdded = 0;
    let added = 0;
    for (const row of rows) {
      const { provider, model, rates } = row;
      const key = `${provider}\0${model}`;
      const wasCurrent = existing.delete(key);
      if (wasCurrent && retainedKeys.has(key)) continue;
      if (!wasCurrent) {
        db.run("INSERT INTO tariffCurrent(source, provider, model) VALUES (?, ?, ?)", [source, provider, model]);
        added++;
      }

      const from = row.effectiveFrom ?? observed;
      const previous = db.get(VERSION_AT, [source, provider, model, from, from]);
      if (previous?.rates === rates
          && (row.effectiveFrom ? previous.effectiveFrom === from : wasCurrent)) {
        if (row.effectiveFrom) recordExplicitDate(db, previous.version, from);
        continue;
      }
      // Split the containing interval. A backdated insertion must not overwrite
      // a subsequent price, or extend a previously withdrawn price into a gap.
      const until = previous ? previous.effectiveTo : db.get(`
        SELECT effectiveFrom FROM tariffVersions
        WHERE source = ? AND provider = ? AND model = ? AND effectiveFrom > ?
          AND (effectiveTo IS NULL OR effectiveTo > effectiveFrom)
        ORDER BY effectiveFrom LIMIT 1
      `, [source, provider, model, from])?.effectiveFrom ?? null;
      if (previous) {
        db.run("UPDATE tariffVersions SET effectiveTo = ? WHERE version = ?", [from, previous.version]);
      }
      const version = db.get(`
        INSERT INTO tariffVersions(source, provider, model, effectiveFrom, effectiveTo, syncedAt, rates)
        VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING version
      `, [source, provider, model, from, until, synced, rates]);
      if (row.effectiveFrom) recordExplicitDate(db, version.version, from);
      versionsAdded++;
    }
    for (const { provider, model } of existing.values()) {
      // End coverage at withdrawal, including any now-cancelled future schedule.
      db.run(`
        UPDATE tariffVersions SET effectiveTo = MAX(effectiveFrom, ?)
        WHERE source = ? AND provider = ? AND model = ? AND (effectiveTo IS NULL OR effectiveTo > ?)
      `, [observed, source, provider, model, observed]);
      db.run("DELETE FROM tariffCurrent WHERE source = ? AND provider = ? AND model = ?", [source, provider, model]);
    }
    if (versionsAdded || added || existing.size) {
      db.run("UPDATE tariffSourceState SET lastChangedAt = ? WHERE source = ?", [checked, source]);
      // Merged reader snapshots and raw upstream responses have different identities.
      if (coverageLoss) {
        db.run("UPDATE tariffSourceState SET lastSyncedAt = ?, etag = NULL, contentHash = NULL WHERE source = ?",
          [synced, source]);
      }
    }
    if (coverageLoss) {
      saveCatalogSync(db, source, { coverageLoss, partialPayload: { etag: tag, contentHash: hash } });
    } else {
      db.run("DELETE FROM _meta WHERE key = ?", [syncKey(source)]);
    }
    return { applied: true, versionsAdded, state: sourceState(db, source) };
  });
}

/** Record a 304 or a failed source check without modifying the saved catalog. */
export async function recordTariffCheck({ source, checkedAt, status, etag, error, errorCode, coverageLoss }) {
  checkSource(source);
  const checked = isoTime(checkedAt, "checkedAt");
  const unchanged = [304, "not-modified", "not_modified", "unchanged"].includes(status);
  const tag = unchanged ? metadata(etag, "etag", 1024) : null;
  const code = errorCode ?? (typeof error === "string" ? error : error?.code);
  const safeError = unchanged ? null
    : Number.isInteger(status) && status >= 400 && status <= 599 ? `http-${status}`
    : ERROR_CODES.has(code) ? code : "error";
  const db = await getAdapter();
  return db.transaction(() => {
    const accepted = db.run(`
      INSERT INTO tariffSourceState(source, lastCheckedAt, status, lastError)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(source) DO UPDATE SET
        lastCheckedAt = excluded.lastCheckedAt, status = excluded.status, lastError = excluded.lastError,
        lastVerifiedAt = CASE WHEN excluded.status = 'not-modified' AND tariffSourceState.lastSyncedAt IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM _meta WHERE key = ?)
          THEN excluded.lastCheckedAt ELSE tariffSourceState.lastVerifiedAt END,
        etag = CASE WHEN excluded.status = 'not-modified' AND tariffSourceState.lastSyncedAt IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM _meta WHERE key = ?)
          THEN COALESCE(?, tariffSourceState.etag) ELSE tariffSourceState.etag END
      WHERE excluded.lastCheckedAt > tariffSourceState.lastCheckedAt
    `, [source, checked, unchanged ? "not-modified" : "error", safeError, syncKey(source), syncKey(source), tag]);
    if (accepted.changes && !unchanged && coverageLoss) {
      const { partialPayload } = sourceState(db, source);
      saveCatalogSync(db, source, { coverageLoss, partialPayload });
    }
    return sourceState(db, source);
  });
}

export async function getTariffSourceState(source) {
  checkSource(source);
  return sourceState(await getAdapter(), source);
}

export async function listTariffHistory(source, provider, model, { limit = 100 } = {}) {
  checkSource(source);
  if (!identifier(provider) || !identifier(model)) return [];
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("Invalid tariff history limit");
  const db = await getAdapter();
  return db.all(`
    SELECT * FROM tariffVersions WHERE source = ? AND provider = ? AND model = ?
    ORDER BY effectiveFrom DESC, version DESC LIMIT ?
  `, [source, provider, model, limit]).map(unpack);
}

/** Look up the latest published effective rate on or before an ISO time. */
export async function findTariffAt(source, provider, model, at) {
  checkSource(source);
  if (!identifier(provider) || !identifier(model)) return null;
  const time = isoTime(at, "at", true);
  return readVersionAt(await getAdapter(), source, provider, model, time);
}

export function findTariffAtSync(db, source, provider, model, at) {
  checkSource(source);
  if (!identifier(provider) || !identifier(model)) return null;
  return readVersionAt(db, source, provider, model, isoTime(at, "at", true));
}

export function findActiveTariffAtSync(db, source, provider, model, at) {
  if (!db.get("SELECT 1 FROM tariffCurrent WHERE source = ? AND provider = ? AND model = ?",
    [source, provider, model])) return null;
  return findTariffAtSync(db, source, provider, model, at);
}

// LiteLLM aliases store the full rate they confirmed. An omitted alias must
// not follow a newer price on its target. Only change the read projection,
// leaving the original version, interval and historical link intact.
function pinDetachedAlias(model, rates, target) {
  if (!compatibleAlias(model, rates.aliasOf)) return;
  const schedule = row => Object.fromEntries(Object.entries(row).filter(([key]) =>
    !["version", "validFrom", "validTo", "aliasOf"].includes(key)));
  if (!target || target.aliasOf || !tariffRatesEqual(schedule(rates), schedule(target))) delete rates.aliasOf;
}

function effectiveRow(db, row, time) {
  const saved = unpack(row);
  if (typeof saved?.rates.aliasOf === "string") {
    const target = unpack(db.get(VERSION_AT, [saved.source, saved.provider, saved.rates.aliasOf, time, time]));
    pinDetachedAlias(saved.model, saved.rates, target?.rates);
  }
  return saved;
}

function readVersionAt(db, source, provider, model, time) {
  return effectiveRow(db, db.get(VERSION_AT, [source, provider, model, time, time]), time);
}

export async function getTariffVersion(version) {
  if (!Number.isSafeInteger(version) || version < 1) return null;
  return unpack((await getAdapter()).get("SELECT * FROM tariffVersions WHERE version = ?", [version]));
}

export async function findCurrentTariff(source, provider, model, at = new Date().toISOString()) {
  checkSource(source);
  if (!identifier(provider) || !identifier(model)) return null;
  const time = isoTime(at, "at", true);
  const db = await getAdapter();
  return effectiveRow(db, db.get(`
    SELECT rate.* FROM tariffCurrent AS current
    JOIN tariffVersions AS rate ON rate.version = (${CURRENT_VERSION})
    WHERE current.source = ? AND current.provider = ? AND current.model = ?
  `, [time, time, source, provider, model]), time);
}

/** Read current membership, effective rates and source metadata in one SQLite snapshot. */
export async function getCurrentTariffSnapshot(source, { at = new Date().toISOString(), includeVersions = false } = {}) {
  checkSource(source);
  const time = isoTime(at, "at", true);
  const db = await getAdapter();
  const rows = db.all(`
    SELECT state.lastSyncedAt AS syncedAt, state.etag, state.contentHash, current.provider, current.model,
      rate.rates, rate.version, rate.effectiveFrom AS validFrom, rate.effectiveTo AS validTo
    FROM tariffSourceState AS state
    LEFT JOIN tariffCurrent AS current ON current.source = state.source
    LEFT JOIN tariffVersions AS rate ON rate.version = (${CURRENT_VERSION})
    WHERE state.source = ? AND state.lastSyncedAt IS NOT NULL
    ORDER BY current.provider, current.model
  `, [time, time, source]);
  if (!rows.length) return null;
  const { syncedAt, etag, contentHash } = rows[0];
  const providers = Object.create(null);
  const aliases = [];
  for (const { provider, model, rates, version, validFrom, validTo } of rows) {
    if (rates === null) continue;
    const schedule = JSON.parse(rates);
    if (schedule.aliasOf) aliases.push([provider, model]);
    (providers[provider] ??= Object.create(null))[model] = includeVersions
      ? { ...schedule, version: String(version), validFrom, validTo }
      : schedule;
  }
  for (const [provider, model] of aliases) {
    const rates = providers[provider][model];
    pinDetachedAlias(model, rates, providers[provider][rates.aliasOf]);
  }
  return { source, syncedAt, etag, contentHash, providers };
}
