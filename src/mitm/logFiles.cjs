const fs = require("node:fs");
const path = require("node:path");

const MITM_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LEGACY_DUMP = /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z_(?:raw|passthrough|intercept-antigravity)_\w{0,80}\.(?:req\.json|res\.txt)$/;
const METADATA_DUMP = /^meta-[0-9a-f-]{36}\.(?:req\.json|res\.txt)$/;

function mitmLogDir(dataDir, create = false) {
  let dir = dataDir;
  for (const child of ["logs", "mitm"]) {
    dir = path.join(dir, child);
    try {
      if (create) {
        try { fs.mkdirSync(dir, { mode: 0o700 }); }
        catch (error) { if (error.code !== "EEXIST") throw error; }
      }
      if (!fs.lstatSync(dir).isDirectory()) return null;
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }
  return dir;
}

function cleanMitmLogs(dataDir, { now = Date.now(), clear = false } = {}) {
  const dir = mitmLogDir(dataDir);
  if (!dir) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const legacy = entry.name === "kiro-debug.log" || LEGACY_DUMP.test(entry.name);
    if (!legacy && !METADATA_DUMP.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      if (legacy || clear || fs.lstatSync(file).mtimeMs <= now - MITM_MAX_AGE_MS) fs.unlinkSync(file);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
}

module.exports = { mitmLogDir, cleanMitmLogs };
