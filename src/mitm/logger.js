const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { DATA_DIR } = require("./paths");
const { LOG_BLACKLIST_URL_PARTS } = require("./config");
const { logText, logTarget } = require("../../open-sse/utils/logRedaction.cjs");
const { mitmLogDir, cleanMitmLogs } = require("./logFiles.cjs");

function time() {
  return new Date().toLocaleTimeString("en-US", { hour12: false });
}

const log = msg => console.log(`[${time()}] [MITM] ${logText(msg)}`);
const err = msg => console.error(`[${time()}] ❌ [MITM] ${logText(msg)}`);

function clearDumpDir() {
  try { cleanMitmLogs(DATA_DIR, { clear: true }); } catch { /* best effort */ }
}

function dumpPath(url, extension) {
  if (url && LOG_BLACKLIST_URL_PARTS.some(part => url.includes(part))) return null;
  const dir = mitmLogDir(DATA_DIR, true);
  return dir && path.join(dir, `meta-${randomUUID()}.${extension}`);
}

const DIAGNOSTIC_HEADERS = new Set(["content-type", "content-encoding", "content-length", "x-amz-target"]);
function metadataHeaders(headers = {}) {
  return Object.fromEntries(Object.entries(headers)
    .filter(([name]) => DIAGNOSTIC_HEADERS.has(name.toLowerCase()))
    .map(([name, value]) => [name, logText(value).slice(0, 512)]));
}

function dumpRequest(req, bodyBuffer, tag = "raw") {
  try {
    const file = dumpPath(req.url, "req.json");
    if (!file) return null;
    fs.writeFileSync(file, JSON.stringify({
      tag: logText(tag),
      method: logText(req.method), url: logTarget(req.url), host: logTarget(req.headers?.host),
      headers: metadataHeaders(req.headers), bodyBytes: bodyBuffer?.byteLength ?? 0,
    }, null, 2), { flag: "wx", mode: 0o600 });
    return file;
  } catch { return null; }
}

// Keep response diagnostics without accumulating or writing intercepted content.
function createResponseDumper(req, tag = "raw") {
  let file;
  try { file = dumpPath(req.url, "res.txt"); } catch { return null; }
  if (!file) return null;
  let status = 0, headers = {}, bodyBytes = 0;
  return {
    writeHeader: (s, h) => { status = s; headers = metadataHeaders(h || {}); },
    writeChunk: chunk => {
      if (typeof chunk === "string") bodyBytes += Buffer.byteLength(chunk);
      else if (chunk?.byteLength) bodyBytes += chunk.byteLength;
    },
    end: () => {
      if (!bodyBytes) return;
      try {
        const out = `STATUS: ${logText(status)}\nHEADERS: ${JSON.stringify(headers, null, 2)}\nTAG: ${logText(tag)}\nBODY BYTES: ${bodyBytes}\n`;
        fs.writeFileSync(file, out, { flag: "wx", mode: 0o600 });
      } catch { /* best effort */ }
    },
    file,
  };
}

module.exports = { log, err, dumpRequest, createResponseDumper, clearDumpDir };
