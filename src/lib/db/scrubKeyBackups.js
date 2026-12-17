import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKUPS_DIR, DATA_DIR, LEGACY_FILES } from "./paths.js";
import { getMetaSync, setMetaSync } from "./helpers/metaStore.js";
import { redactLegacyUsage } from "./migrations/006-encrypted-gateway-keys.js";
import { redactDailyKeys, usageIdentity } from "./helpers/usageFingerprint.js";
import { isSafeBackupDirectory, protectSnapshot } from "./backup.js";
import { readProviderKey } from "./helpers/providerEncryption.js";
import { loadSqlJs } from "./helpers/sqlJs.js";
import { hasPrivateConfig } from "./helpers/privateConfig.js";

const META_KEY = "scrubbedCredentialBackupsV3";
const backupName = /^(?:schema-\d+-to-\d+|migrate-from-json)-/;
const legacyNames = Object.values(LEGACY_FILES).map(file => path.basename(file));
const quote = name => '"' + name.replaceAll('"', '""') + '"';

function privateReplace(file, bytes) {
  const temp = file + "." + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function readRegular(file, expected) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const actual = fs.fstatSync(fd);
    if (!actual.isFile() || actual.ino !== expected.ino || actual.dev !== expected.dev) {
      throw new Error("Backup file changed before cleanup");
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function scrubJson(bytes, name) {
  const data = JSON.parse(bytes.toString("utf8"));
  if (name === "db.json" && (data?.providerConnections?.length || hasPrivateConfig(data))) return "encrypt";
  let changed = false;
  if (name === path.basename(LEGACY_FILES.usage)) {
    for (const entry of data?.history ?? []) {
      if (typeof entry?.apiKey !== "string") continue;
      const identity = usageIdentity(entry.apiKey);
      if (entry.apiKey !== identity) {
        entry.apiKey = identity;
        changed = true;
      }
    }
    for (const day of Object.values(data?.dailySummary ?? {})) {
      if (redactDailyKeys(day)) changed = true;
    }
  }
  const rows = Array.isArray(data?.apiKeys) ? data.apiKeys : [];
  const keyed = rows.filter(row => row && Object.hasOwn(row, "key"));
  if (keyed.length) {
    for (const row of keyed) delete row.key;
    data.gatewayKeysScrubbed = true;
    changed = true;
  }
  return changed ? JSON.stringify(data) + "\n" : null;
}

async function scrubSqlite(bytes) {
  // Work in memory; SQLite must not open any adjacent journal or WAL files.
  const { Database } = await loadSqlJs();
  const copy = new Database(bytes);
  try {
    for (const table of ["providerConnections", "proxyPools", "providerNodes", "settings"]) {
      if (!copy.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='" + table + "'").length) continue;
      if (table === "settings") {
        const raw = copy.exec("SELECT data FROM settings LIMIT 1")[0]?.values[0][0];
        if (raw?.trimStart().startsWith("{") && hasPrivateConfig({ settings: JSON.parse(raw) })) return "encrypt";
      } else if (copy.exec("SELECT 1 FROM " + table + " LIMIT 1").length) return "encrypt";
    }
    const columns = copy.exec("PRAGMA table_info(apiKeys)")[0]?.values ?? [];
    const key = columns.find(row => row[1] === "key");
    if (!key) return null;
    if (key[3]) {
      // Old app schemas had a UNIQUE NOT NULL key: make only that column
      // nullable so all rows can be scrubbed without losing key metadata.
      const [[sql]] = copy.exec("SELECT sql FROM sqlite_schema WHERE name='apiKeys' AND type='table'")[0].values;
      const ddl = sql.replace(/([(,]\s*(?:"key"|key)\s+TEXT(?:\s+UNIQUE)?)\s+NOT\s+NULL\b/i, "$1");
      if (ddl === sql) throw new Error("Unexpected legacy key column definition");
      const objects = copy.exec("SELECT sql FROM sqlite_schema WHERE tbl_name='apiKeys' AND type IN ('index','trigger') AND sql IS NOT NULL")[0]?.values ?? [];
      const selectors = columns.map(row => row[1] === "key" ? "NULL" : quote(row[1]));
      copy.run("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
      copy.run(ddl.replace(/^CREATE TABLE (?:IF NOT EXISTS )?(?:"apiKeys"|apiKeys)(?=\s*\()/i, "CREATE TABLE apiKeys_scrubbed"));
      copy.run(`INSERT INTO apiKeys_scrubbed SELECT ${selectors.join(",")} FROM apiKeys`);
      copy.run("DROP TABLE apiKeys; ALTER TABLE apiKeys_scrubbed RENAME TO apiKeys");
      for (const [statement] of objects) copy.run(statement);
    } else {
      copy.run("UPDATE apiKeys SET key=NULL WHERE key IS NOT NULL");
    }
    copy.run("CREATE TABLE IF NOT EXISTS _meta(key TEXT PRIMARY KEY, value TEXT)");
    copy.run("INSERT OR REPLACE INTO _meta(key,value) VALUES('gatewayKeysScrubbed','1')");
    const all = (sql, params) => {
      const result = copy.exec(sql, params)[0];
      return result?.values.map(row => Object.fromEntries(result.columns.map((name, i) => [name, row[i]]))) ?? [];
    };
    redactLegacyUsage({ all, get: (sql, params) => all(sql, params)[0], run: copy.run.bind(copy) });
    copy.run("VACUUM");
    return copy.export();
  } finally {
    copy.close();
  }
}

const fingerprint = info => [info.dev, info.ino, info.size, info.mtimeMs, info.ctimeMs].join(":");

export async function scrubKeyBackups(adapter) {
  try {
    const done = JSON.parse(getMetaSync(adapter, META_KEY, "{}"));
    const current = {};
    async function scrub(dir, names) {
      if (!isSafeBackupDirectory(dir)) return;
      for (const name of names) {
        const file = path.join(dir, name);
        const id = path.relative(DATA_DIR, file);
        try {
          if (!isSafeBackupDirectory(dir)) return;
          const info = fs.lstatSync(file, { throwIfNoEntry: false });
          if (!info?.isFile()) continue;
          if (done[id] !== fingerprint(info)) {
            const bytes = readRegular(file, info);
            const cleaned = name === "data.sqlite" ? await scrubSqlite(bytes) : scrubJson(bytes, name);
            if (cleaned !== null) {
              if (!isSafeBackupDirectory(dir) || fingerprint(fs.lstatSync(file)) !== fingerprint(info)) {
                throw new Error("Backup file changed during cleanup");
              }
              if (cleaned === "encrypt") {
                if (name === "data.sqlite" && ["-wal", "-shm", "-journal"].some(ext => fs.existsSync(file + ext))) {
                  throw new Error("Snapshot has SQLite sidecars");
                }
                protectSnapshot(file, readProviderKey(adapter), bytes);
                continue;
              }
              privateReplace(file, cleaned);
            }
          }
          current[id] = fingerprint(fs.lstatSync(file));
        } catch (error) {
          console.warn(`[DB][migrate] Gateway key backup cleanup failed for ${id}: ${error.code || error.name}`);
        }
      }
    }
    await scrub(DATA_DIR, legacyNames);
    if (isSafeBackupDirectory(BACKUPS_DIR)) {
      for (const entry of fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })) {
        if (entry.isDirectory() && backupName.test(entry.name)) {
          await scrub(path.join(BACKUPS_DIR, entry.name), ["data.sqlite", ...legacyNames]);
        }
      }
    }
    if (JSON.stringify(done) !== JSON.stringify(current)) setMetaSync(adapter, META_KEY, JSON.stringify(current));
  } catch (error) {
    console.warn("[DB][migrate] Gateway key backup cleanup failed:", error.code || error.name);
  }
}
