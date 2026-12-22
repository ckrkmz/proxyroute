// DB safety backups — taken ONLY before a schema change (see migrate.js).
//
// ⚠️ AGENT/DEV NOTES:
// - Backups are a best-effort safety net before schema migrations. There is NO
//   automated restore path; recovery is manual (copy a backup file back).
// - Backups intentionally EXCLUDE the `requestDetails` table (observability log,
//   auto-pruned, non-critical) so a multi-hundred-MB DB backs up as a few MB.
// - Only the newest KEEP_BACKUPS are kept; older ones are pruned automatically.
//   Only directories named by makeBackupDir count. Anything an operator put
//   here is never deleted.
import fs from "node:fs";
import path from "node:path";
import { BACKUPS_DIR } from "./paths.js";
import { timestampSlug, getAppVersion } from "./version.js";
import { seal, unseal } from "./helpers/envelope.mjs";
import { randomUUID } from "node:crypto";

const KEEP_BACKUPS = 3;
const ownBackup = /^(?:schema-\d+-to-\d+|migrate-from-json)-.+-\d{8}-\d{6}(?:-[A-Za-z0-9]{6})?$/;

// Tables excluded from safety backups (large, non-critical, reproducible).
const BACKUP_EXCLUDE_TABLES = ["requestDetails"];

// The pre-migration database still uses the old schema. Authenticate the
// entire file, then verify the on-disk bytes before retiring its plaintext.
export function protectSnapshot(file, key, bytes = fs.readFileSync(file)) {
  const identity = ["migration-backup", path.basename(file)];
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, seal(key, identity, bytes), { mode: 0o600, flag: "wx", flush: true });
    if (!unseal(key, identity, fs.readFileSync(temp, "utf8")).equals(bytes)) throw new Error("Snapshot verification failed");
    const destination = file + ".enc";
    // Do not overwrite a previous recovery file.
    fs.linkSync(temp, destination);
    if (process.platform !== "win32") {
      const fd = fs.openSync(path.dirname(file), "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    fs.unlinkSync(file);
  } finally { fs.rmSync(temp, { force: true }); }
}

export function isSafeBackupDirectory(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
    fs.realpathSync(dir) === path.resolve(dir);
}

export function makeBackupDir(label) {
  // Create the backup root inside the migration's required-backup guard.
  fs.mkdirSync(BACKUPS_DIR, { recursive: true, mode: 0o700 });
  if (!isSafeBackupDirectory(BACKUPS_DIR)) throw new Error("Unsafe backup directory");
  // A dotted version inside the slug looks like a JWT to the log redactor.
  const ver = getAppVersion().replaceAll(".", "-");
  const slug = `${label}-${ver}-${timestampSlug()}`;
  return fs.mkdtempSync(path.join(BACKUPS_DIR, slug + "-"));
}

export function backupFile(srcPath, destDir, destName = null) {
  if (!fs.lstatSync(srcPath, { throwIfNoEntry: false })?.isFile()) return null;
  const name = destName || path.basename(srcPath);
  const dest = path.join(destDir, name);
  fs.copyFileSync(srcPath, dest, fs.constants.COPYFILE_EXCL);
  if (process.platform !== "win32") fs.chmodSync(dest, 0o600);
  return dest;
}

// Lightweight DB backup via ATTACH: create an empty sqlite file, copy every
// table EXCEPT the excluded ones into it. Avoids duplicating the huge
// observability log, so the backup stays small regardless of DB size.
export function backupDbLite(adapter, destDir, destName = "data.sqlite") {
  const dest = path.join(destDir, destName);
  if (adapter.backupLite) {
    adapter.backupLite(dest, BACKUP_EXCLUDE_TABLES);
    return dest;
  }
  const escaped = dest.replace(/'/g, "''");

  adapter.exec(`ATTACH DATABASE '${escaped}' AS bak`);
  try {
    const excluded = new Set(BACKUP_EXCLUDE_TABLES);
    const tables = adapter
      .all(`SELECT name, sql FROM main.sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY (name='apiKeys') DESC`)
      .filter((t) => !excluded.has(t.name));

    adapter.transaction(() => {
      for (const t of tables) {
        // Recreate table structure in backup DB, then copy rows.
        const createSql = t.sql.replace(/CREATE TABLE\s+/i, "CREATE TABLE bak.");
        adapter.exec(createSql);
        adapter.exec(`INSERT INTO bak.${t.name} SELECT * FROM main.${t.name}`);
      }
      if (tables.some(t => t.name === "apiKeys") &&
          adapter.get("SELECT (SELECT count(*) FROM bak.apiKeys) = (SELECT count(*) FROM main.apiKeys) AS ok").ok !== 1)
        throw new Error("Incomplete gateway key backup");
      if (tables.some(t => t.name === "providerConnections") &&
          adapter.get("SELECT (SELECT count(*) FROM bak.providerConnections) = (SELECT count(*) FROM main.providerConnections) AS ok").ok !== 1)
        throw new Error("Incomplete provider backup");
    });
  } finally {
    try { adapter.exec("DETACH DATABASE bak"); } catch {}
  }
  return dest;
}

export function pruneOldBackups() {
  try {
    if (!isSafeBackupDirectory(BACKUPS_DIR)) return;
    const entries = fs.readdirSync(BACKUPS_DIR, { withFileTypes: true })
      .filter(e => e.isDirectory() && ownBackup.test(e.name))
      .map(e => {
        const full = path.join(BACKUPS_DIR, e.name);
        return { full, info: fs.lstatSync(full, { throwIfNoEntry: false }) };
      })
      .filter(e => e.info?.isDirectory())
      .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
    for (const old of entries.slice(KEEP_BACKUPS)) {
      try { fs.rmSync(old.full, { recursive: true, force: true }); } catch {}
    }
  } catch (error) {
    console.warn("[DB] Backup pruning failed:", error.code || error.name);
  }
}
