import { getDiskLevel } from "../diskSpace.js";
import { cleanMitmLogs } from "../../mitm/logFiles.cjs";
import { BODY_FIELDS } from "../observability/logPrivacy.js";
import {
  DEFAULT_AUDIT_RETENTION_DAYS, LOG_RETENTION_CEILING_LIMIT_DAYS, LOG_RETENTION_INTERVAL_MS, MAX_LOG_RETENTION_DAYS,
  MIN_AUDIT_RETENTION_DAYS, MIN_LOG_RETENTION_DAYS,
} from "../../shared/constants/logStorage.js";
import { parseJson } from "./helpers/jsonCol.js";

export const DAY_MS = 86400000;
const BATCH_SIZE = 5000;
const SAVE_IF_CHANGED = { saveOnlyIfChanged: true };
const BODY_PATHS = BODY_FIELDS.map(field => `$.${field}`);
const BODY_REMOVAL = `data=CASE WHEN json_valid(data) THEN json_remove(data,${BODY_PATHS.map(() => "?").join(",")})
  ELSE '{}' END, bodyExpiresAt=NULL`;
const LOG_TABLES = [
  ["usageHistory", "timestamp"], ["usageDaily", "dateKey"],
  ["requestDetails", "timestamp"],
];

let warnedCeiling = null;

// Operator-set ceiling (LOG_RETENTION_MAX_DAYS). Invalid values fall back to the default ceiling.
export function maxLogRetentionDays(env = process.env) {
  const raw = env.LOG_RETENTION_MAX_DAYS?.trim();
  if (!raw) return MAX_LOG_RETENTION_DAYS;
  const days = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isSafeInteger(days) && days >= MIN_LOG_RETENTION_DAYS && days <= LOG_RETENTION_CEILING_LIMIT_DAYS) return days;
  if (warnedCeiling !== raw) {
    warnedCeiling = raw;
    console.warn(`[logs] Ignoring LOG_RETENTION_MAX_DAYS; expected an integer from ${MIN_LOG_RETENTION_DAYS} to ${LOG_RETENTION_CEILING_LIMIT_DAYS}. Using ${MAX_LOG_RETENTION_DAYS}.`);
  }
  return MAX_LOG_RETENTION_DAYS;
}

// Single-argument on purpose: callers use it with Array.prototype.map.
export const validRetention = days => Number.isSafeInteger(days) &&
  days >= MIN_LOG_RETENTION_DAYS && days <= maxLogRetentionDays();

// Unset retention keeps the 90-day default even when the ceiling is raised.
export function logRetentionDays(days) {
  const max = maxLogRetentionDays();
  return Number.isInteger(days)
    ? Math.min(max, Math.max(MIN_LOG_RETENTION_DAYS, days))
    : Math.min(MAX_LOG_RETENTION_DAYS, max);
}

// Kept in _meta, outside the portable settings: a configuration import must not shorten it.
export const AUDIT_RETENTION_KEY = "auditLogRetentionDays";

// An operator-set LOG_RETENTION_MAX_DAYS also caps the audit log, even below the usual floor.
export function auditRetentionBounds(env = process.env) {
  const max = env.LOG_RETENTION_MAX_DAYS?.trim() ? maxLogRetentionDays(env) : LOG_RETENTION_CEILING_LIMIT_DAYS;
  return { min: Math.min(MIN_AUDIT_RETENTION_DAYS, max), max };
}

export function validAuditRetention(days) {
  const { min, max } = auditRetentionBounds();
  return Number.isSafeInteger(days) && days >= min && days <= max;
}

export function auditRetention(db) {
  const { min, max } = auditRetentionBounds();
  const stored = Number(db.get("SELECT value FROM _meta WHERE key=?", [AUDIT_RETENTION_KEY])?.value);
  let days = Number.isSafeInteger(stored) && stored > 0 ? stored : DEFAULT_AUDIT_RETENTION_DAYS;
  if (days !== stored) {
    // Earlier releases had one setting for all logs. Respect a shorter period chosen there.
    const shared = parseJson(db.get("SELECT data FROM settings WHERE id=1")?.data, null)?.auditRetentionDays;
    if (Number.isSafeInteger(shared) && shared < MAX_LOG_RETENTION_DAYS) days = shared;
  }
  return { days: Math.min(max, Math.max(min, days)), min, max };
}

export function activeDebugUntil(db, now = Date.now()) {
  const until = db.get("SELECT json_extract(data, '$.debugBodyLoggingUntil') AS until FROM settings WHERE id=1")?.until;
  return typeof until === "string" && Date.parse(until) > now ? until : null;
}

// End or replace a live capture window without extending previously written bodies.
export function endCaptureWindow(db, now = Date.now()) {
  const old = activeDebugUntil(db, now);
  if (old) db.run("UPDATE requestDetails SET bodyExpiresAt=? WHERE bodyExpiresAt=?",
    [new Date(now + DAY_MS).toISOString(), new Date(Date.parse(old) + DAY_MS).toISOString()]);
}

export function cleanLogs(db, now = Date.now(), dataDir) {
  const settings = parseJson(db.get("SELECT data FROM settings WHERE id=1")?.data, null);
  const cutoff = new Date(now - logRetentionDays(settings?.auditRetentionDays) * DAY_MS);
  const timestamp = cutoff.toISOString();
  // Daily aggregates use local dates; keep the day that overlaps the cutoff.
  const dateKey = `${cutoff.getFullYear()}-${String(cutoff.getMonth() + 1).padStart(2, "0")}-${String(cutoff.getDate()).padStart(2, "0")}`;
  // Quotas and budget balances use apiKeys and budgetReservations, independent of these logs.
  for (const [table, column] of LOG_TABLES) {
    db.run(`DELETE FROM ${table} WHERE rowid IN (
      SELECT rowid FROM ${table} WHERE ${column} < ? ORDER BY ${column} LIMIT ?
    )`, [column === "dateKey" ? dateKey : timestamp, BATCH_SIZE], SAVE_IF_CHANGED);
  }

  const auditCutoff = new Date(now - auditRetention(db).days * DAY_MS).toISOString();
  db.run(`DELETE FROM auditLog WHERE rowid IN (
    SELECT rowid FROM auditLog WHERE timestamp < ? ORDER BY timestamp LIMIT ?
  )`, [auditCutoff, BATCH_SIZE], SAVE_IF_CHANGED);

  let critical = false;
  try { critical = getDiskLevel() === "critical"; } catch { /* run normal expiry if space is unknown */ }
  const bodyFilter = critical ? "bodyExpiresAt IS NOT NULL" : "bodyExpiresAt <= ?";
  db.run(`UPDATE requestDetails SET ${BODY_REMOVAL} WHERE rowid IN (
      SELECT rowid FROM requestDetails WHERE ${bodyFilter} ORDER BY bodyExpiresAt LIMIT ?
    )`, [...BODY_PATHS, ...(critical ? [] : [new Date(now).toISOString()]), BATCH_SIZE], SAVE_IF_CHANGED);

  // An invalid or absent expiry never authorizes payload retention. Keep the
  // ordinary expiry query indexable, and isolate invalid JSON from valid rows.
  db.run(`UPDATE requestDetails SET ${BODY_REMOVAL} WHERE rowid IN (
    SELECT rowid FROM requestDetails WHERE CASE
      WHEN NOT json_valid(data) THEN 1
      WHEN bodyExpiresAt IS NULL THEN ${BODY_PATHS.map(() => "json_type(data, ?) IS NOT NULL").join(" OR ")}
      ELSE strftime('%Y-%m-%dT%H:%M:%fZ',bodyExpiresAt) IS NOT bodyExpiresAt
    END ORDER BY rowid LIMIT ?
  )`, [...BODY_PATHS, ...BODY_PATHS, BATCH_SIZE], SAVE_IF_CHANGED);

  if (dataDir) {
    try { cleanMitmLogs(dataDir, { now, clear: critical }); }
    catch { console.warn("[logs] MITM diagnostic cleanup failed"); }
  }
}

export function startLogMaintenance(db, dataDir) {
  const run = () => {
    try { cleanLogs(db, Date.now(), dataDir); } catch { console.warn("[logs] Retention cleanup failed"); }
  };
  run();
  const timer = setInterval(run, LOG_RETENTION_INTERVAL_MS);
  timer.unref?.();
  return timer;
}
