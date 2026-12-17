import { seal, unseal } from "./envelope.mjs";
import { FatalStartupError } from "../fatalStartupError.js";

const tables = ["settings", "proxyPools", "providerNodes"];
const reserved = "_sealedConfig";
const invalid = () => new FatalStartupError("Invalid encrypted configuration; restore the matching database and provider key");
// Only the fields used by SQL or transaction-local operational readers remain
// queryable. New settings (including nested provider metadata) default to private.
const operational = new Set(["sessionEpoch", "debugBodyLoggingUntil", "auditRetentionDays",
  "resetCreditAutoUse", "enableObservability", "observabilityMaxRecords", "observabilityBatchSize",
  "observabilityFlushIntervalMs", "observabilityMaxJsonSize"]);
const privateSetting = name => !operational.has(name);

export function hasPrivateConfig(data) {
  return data?.proxyPools?.length || data?.providerNodes?.length ||
    Object.keys(data?.settings ?? {}).some(privateSetting);
}

function parse(text) {
  try {
    const data = JSON.parse(text);
    if (data && typeof data === "object" && !Array.isArray(data)) return data;
  } catch { /* sanitized below */ }
  throw invalid();
}

function identity(table, id) {
  if (!tables.includes(table) || !id || String(id).includes("\0")) throw invalid();
  return [table, String(id), "configuration"];
}

export function sealConfig(key, table, id, data) {
  if (Object.hasOwn(data, reserved)) throw invalid();
  const visible = Object.create(null);
  const hidden = Object.create(null);
  for (const [name, value] of Object.entries(data)) {
    if (table === "settings" && !privateSetting(name)) visible[name] = value;
    else hidden[name] = value;
  }
  visible[reserved] = seal(key, identity(table, id), Buffer.from(JSON.stringify(hidden)));
  return JSON.stringify(visible);
}

export function openConfig(key, table, row) {
  const visible = parse(row.data);
  const sealed = visible[reserved];
  delete visible[reserved];
  if (Object.keys(visible).some(name => table !== "settings" || privateSetting(name))) throw invalid();
  try {
    const hidden = parse(unseal(key, identity(table, row.id), sealed).toString("utf8"));
    return { ...visible, ...hidden };
  } catch { throw invalid(); }
}

// Called in the same SQLite transaction as the provider key version stamp.
export function transformConfig(db, old, next) {
  for (const table of tables) {
    if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", [table])) continue;
    for (const row of db.all("SELECT id, data FROM " + table)) {
      const data = old ? openConfig(old, table, row) : parse(row.data);
      if (old === next) continue;
      const encoded = sealConfig(next, table, row.id, data);
      openConfig(next, table, { ...row, data: encoded });
      db.run("UPDATE " + table + " SET data=? WHERE id=?", [encoded, row.id]);
      if (!old) db.run("INSERT OR REPLACE INTO _meta VALUES('gatewayKeyCleanupPending','1')");
    }
  }
}
