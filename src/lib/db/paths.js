import path from "node:path";
import fs from "node:fs";
import { DATA_DIR, restrictPermissions } from "@/lib/dataDir.js";

export { DATA_DIR };
export const DB_DIR = path.join(DATA_DIR, "db");
export const DATA_FILE = path.join(DB_DIR, "data.sqlite");
export const BACKUPS_DIR = path.join(DB_DIR, "backups");
export const LEGACY_FILES = {
  main: path.join(DATA_DIR, "db.json"),
  usage: path.join(DATA_DIR, "usage.json"),
  disabled: path.join(DATA_DIR, "disabledModels.json"),
  details: path.join(DATA_DIR, "request-details.json"),
};
export function ensureDirs() {
  for (const dir of [DATA_DIR, DB_DIR]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    restrictPermissions(dir, 0o700);
  }
  // Native SQLite inherits the main file's permissions for journal/WAL files.
  try { fs.closeSync(fs.openSync(DATA_FILE, "wx", 0o600)); }
  catch (error) { if (error.code !== "EEXIST") throw error; }
  restrictPermissions(DATA_FILE, 0o600);
}
