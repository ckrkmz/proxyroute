import fs from "node:fs";
import { configuredDataDir, defaultDataDir } from "./dataDirPath.js";

export function getDataDir() {
  const configured = configuredDataDir();
  if (!configured) {
    if (process.env.DATA_DIR) console.warn(`[DATA_DIR] '${process.env.DATA_DIR}' is a Unix path on Windows → fallback to default`);
    return defaultDataDir();
  }

  try {
    fs.mkdirSync(configured, { recursive: true, mode: 0o700 });
    return configured;
  } catch (e) {
    if (e?.code === "EACCES" || e?.code === "EPERM") {
      console.warn(`[DATA_DIR] '${configured}' not writable → fallback ~/.proxyroute`);
      return defaultDataDir();
    }
    throw e;
  }
}

export const DATA_DIR = getDataDir();

export function restrictPermissions(target, mode) {
  // Windows uses ACLs; POSIX permission bits do not describe access there.
  if (process.platform === "win32") return;
  try {
    const stat = fs.statSync(target);
    if (!(stat.mode & 0o077)) return;
    if (stat.uid !== process.getuid()) {
      console.warn(`[DATA_DIR] '${target}' is accessible to other users and is owned by another user; set mode ${mode.toString(8)}.`);
      return;
    }
    fs.chmodSync(target, mode);
  } catch (error) {
    console.warn(`[DATA_DIR] Could not restrict permissions on '${target}': ${error.code || error.message}`);
  }
}
