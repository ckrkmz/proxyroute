import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DATA_DIR, DB_DIR } from "../paths.js";
import { FatalStartupError } from "../fatalStartupError.js";
import { seal, unseal } from "./envelope.mjs";
import { vaultKey } from "./vaultTransit.mjs";
import { openConfig, sealConfig, transformConfig } from "./privateConfig.js";

const active = new WeakMap();
const vaultKeys = Symbol.for("proxyroute.providerVaultKeys");
const invalid = () => new FatalStartupError("Provider key unavailable or invalid; restore the matching provider key and database");
const corrupt = () => new FatalStartupError("Invalid provider credentials; check the matching key and database backup");
const versionNumber = v => /^[1-9][0-9]{0,8}$/.test(v) ? Number(v) : 0;

function keyDirectory(create) {
  const dir = process.env.PROXYROUTE_PROVIDER_KEY_DIR || path.join(DATA_DIR, "provider-keys");
  if (!path.isAbsolute(dir)) throw invalid();
  if (create) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const base = fs.realpathSync(dir);
  const db = fs.existsSync(DB_DIR) ? fs.realpathSync(DB_DIR) : path.resolve(DB_DIR);
  if (base === db || base.startsWith(db + path.sep) || !fs.lstatSync(dir).isDirectory()) throw invalid();
  return dir;
}

// Resolve remote material before entering any SQLite writer transaction.
export async function prepareVaultKeys(db) {
  if (process.env.PROXYROUTE_PROVIDER_KEY_MODE !== "vault") return;
  try {
    const saved = db.get("SELECT value FROM _meta WHERE key='providerKek'")?.value;
    const version = saved ? versionNumber(saved.split(":")[0]) : 1;
    const target = versionNumber(process.env.PROXYROUTE_PROVIDER_KEY_VERSION ?? version);
    if (!version || (target !== version && target !== version + 1)) throw invalid();
    const dir = keyDirectory(true);
    const keys = new Map();
    if (saved && !saved.endsWith(":vault")) {
      // Opt in from a file-backed installation only via an explicit rotation.
      if (target !== version + 1) throw invalid();
      keys.set(version, loadProviderKey(version, false, "external"));
    } else {
      keys.set(version, await vaultKey(dir, version, !saved));
    }
    if (target !== version) keys.set(target, await vaultKey(dir, target, true));
    Object.defineProperty(db, vaultKeys, { value: keys, configurable: true });
  } catch {
    throw new FatalStartupError("Vault Transit initialization failed; check TLS, agent token, policy, key directory and version");
  }
}

export function loadProviderKey(version, create = false, mode = process.env.PROXYROUTE_PROVIDER_KEY_MODE ?? "local") {
  const external = mode === "external";
  if (!versionNumber(version) || !["local", "external"].includes(mode)) throw invalid();
  try {
    const dir = keyDirectory(create && !external);
    const file = path.join(dir, "v" + version + ".key");
    if (create && !external && !fs.existsSync(file)) {
      const tmp = file + "." + randomUUID();
      try {
        fs.writeFileSync(tmp, randomBytes(32), { mode: 0o600, flag: "wx", flush: true });
        try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== "EEXIST") throw e; }
      } finally { fs.rmSync(tmp, { force: true }); }
      if (process.platform !== "win32") {
        const fd = fs.openSync(dir, "r");
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      }
    }
    const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size !== 32 || (process.platform !== "win32" && (stat.mode & 0o077))) throw invalid();
      const key = fs.readFileSync(fd);
      if (key.length !== 32) throw invalid();
      return { version: Number(version), key };
    } finally { fs.closeSync(fd); }
  } catch { throw invalid(); }
}

const keyCheck = ({ key, version }) => createHmac("sha256", key)
  .update("proxyroute:provider-kek:v1:" + version).digest("hex");
const reference = key => key.version + ":" + keyCheck(key) + (key.vault ? ":vault" : "");

function resolveKey(db, version, create = false) {
  if (process.env.PROXYROUTE_PROVIDER_KEY_MODE !== "vault") return loadProviderKey(version, create);
  const key = db[vaultKeys]?.get(version);
  if (!key) throw invalid();
  return key;
}

export function readProviderKey(db, initial = false) {
  const row = db.get("SELECT value FROM _meta WHERE key='providerKek'");
  if (!row) {
    if (!initial) throw invalid();
    return resolveKey(db, 1, true);
  }
  const version = versionNumber(row.value.split(":")[0]);
  const key = resolveKey(db, version);
  if (row.value !== reference(key)) throw invalid();
  return key;
}

function remember(db, key) {
  db.run("INSERT OR REPLACE INTO _meta(key, value) VALUES('providerKek', ?)", [reference(key)]);
}

// Independent SQLite connections and Next.js bundles share the published
// version. Only the startup migration may create or rotate the key.
function existingKey(db) {
  if (!active.has(db)) active.set(db, readProviderKey(db));
  return active.get(db);
}

function writeKey(db) {
  const key = existingKey(db);
  if (db.get("SELECT value FROM _meta WHERE key='providerKek'")?.value !== reference(key)) throw invalid();
  return key;
}

export const encodeConfig = (db, table, id, data) => sealConfig(writeKey(db), table, id, data);
export const decodeConfig = (db, table, row) => openConfig(existingKey(db), table, row);

function identity(row) {
  const fields = [row.id, row.provider, row.authType];
  if (!fields.every(field => typeof field === "string" && field && !field.includes("\0"))) throw corrupt();
  return ["providerConnections", ...fields, "private"];
}

// Only operational fields used by JSON1 health queries may be stored outside
// the sealed payload. All provider-specific fields, including future ones, default to private.
const healthFields = new Set(["testStatus", "lastErrorAt", "errorCode", "lastSuccessAt", "observedErrorAt",
  "lastErrorCategory", "reportedResetAt", "reportedQuotaPercent", "reportedQuotaUntil", "rateLimitedUntil", "unavailableUntil"]);
const healthField = name => healthFields.has(name) || name.startsWith("modelLock_");

export function encodeConnection(db, row, data, key) {
  if (!key) key = writeKey(db);
  const health = Object.create(null);
  const rest = Object.create(null);
  for (const [field, value] of Object.entries(data)) {
    if (healthField(field) && (value == null || ["string", "number", "boolean"].includes(typeof value))) health[field] = value;
    else rest[field] = value;
  }
  // Health needs only a presence signal for the legacy error timestamp.
  if (rest.lastError) health.lastError = true;
  health.sealed = seal(key, identity(row), Buffer.from(JSON.stringify(rest)));
  return JSON.stringify(health);
}

function parseData(data) {
  const obj = JSON.parse(data);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw corrupt();
  return obj;
}

export function decodeConnection(db, row, key = existingKey(db)) {
  try {
    const { sealed, lastError, ...health } = parseData(row.data);
    if (Object.keys(health).some(name => !healthField(name))) throw corrupt();
    const data = parseData(unseal(key, identity(row), sealed).toString("utf8"));
    return { ...health, ...data };
  } catch { throw corrupt(); }
}

function visit(db, fn) {
  if (!db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='providerConnections'")) return;
  let cursor = null;
  for (;;) {
    const rows = db.all("SELECT rowid AS n,id,provider,authType,data FROM providerConnections WHERE (? IS NULL OR rowid>?) ORDER BY rowid LIMIT 128", [cursor, cursor]);
    for (const row of rows) fn(row);
    if (rows.length < 128) return;
    cursor = rows.at(-1).n;
  }
}

export function migrateProviders(db) {
  const key = readProviderKey(db, true);
  const alreadySealed = db.get("SELECT 1 FROM _meta WHERE key='providerKek'");
  visit(db, row => {
    if (alreadySealed) return decodeConnection(db, row, key);
    let data;
    try { data = parseData(row.data); } catch { throw corrupt(); }
    if (Object.hasOwn(data, "sealed")) throw corrupt();
    const encoded = encodeConnection(db, row, data, key);
    decodeConnection(db, { ...row, data: encoded }, key);
    db.run("UPDATE providerConnections SET data=? WHERE id=?", [encoded, row.id]);
    db.run("INSERT OR REPLACE INTO _meta VALUES('gatewayKeyCleanupPending','1')");
  });
  remember(db, key);
}

export function initializeProviderEncryption(db) {
  const key = readProviderKey(db);
  const requested = versionNumber(process.env.PROXYROUTE_PROVIDER_KEY_VERSION ?? key.version);
  if (requested !== key.version && requested !== key.version + 1) throw invalid();
  let next = key;
  db.transaction(() => {
    if (requested !== key.version) {
      next = resolveKey(db, requested, true);
      if (next.key.equals(key.key)) throw invalid();
    }
    visit(db, row => {
      const data = decodeConnection(db, row, key);
      if (next !== key) {
        const encoded = encodeConnection(db, row, data, next);
        decodeConnection(db, { ...row, data: encoded }, next);
        db.run("UPDATE providerConnections SET data=? WHERE id=?", [encoded, row.id]);
      }
    });
    transformConfig(db, key, next);
    if (next !== key) remember(db, next);
  });
  active.set(db, next);
  if (db[vaultKeys] && next !== key) db[vaultKeys].delete(key.version);
}
