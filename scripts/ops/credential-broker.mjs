import { createServer } from "node:http";
import https from "node:https";
import { chmodSync, closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { pipeline, Transform } from "node:stream";

const alias = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_REQUEST_BYTES = 128 * 1024 ** 2;
const ANTHROPIC_VERSION = "2023-06-01";
const protocols = [
  ["openai-chat", "/chat/completions"],
  ["openai-responses", "/responses"],
  ["anthropic-messages", "/messages"],
];
const invalid = () => new Error("Invalid credential broker configuration");
function entries(config) {
  if (!config || typeof config !== "object" || Array.isArray(config)) throw invalid();
  const map = new Map();
  for (const [id, item] of Object.entries(config)) {
    if (!alias.test(id) || !item || !Array.isArray(item.models) || !item.models.length ||
        !item.models.every(m => typeof m === "string" && m.length > 0) ||
        typeof item.key !== "string" || !/^[!-~]+$/.test(item.key) || typeof item.url !== "string") throw invalid();
    let url;
    try { url = new URL(item.url); } catch { throw invalid(); }
    const protocol = protocols.find(([, suffix]) => url.pathname.endsWith(suffix))?.[0];
    if (url.protocol !== "https:" || url.username || url.password || /[?#]/.test(url.href) ||
        !protocol || (item.protocol !== undefined && item.protocol !== protocol) ||
        item.models.some(model => model.includes(item.key))) throw invalid();
    map.set(id, { url: url.href, protocol, key: item.key, models: [...new Set(item.models)] });
  }
  if (!map.size) throw invalid();
  return map;
}

function deny(res, status) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: { message: "Credential broker request failed", status } }));
}

function authHeaders(target) {
  return target.protocol === "anthropic-messages"
    ? { "x-api-key": target.key, "anthropic-version": ANTHROPIC_VERSION }
    : { authorization: `Bearer ${target.key}` };
}

// Reject literal credential echoes, including across network chunks and with
// ordinary JSON escaping. Hold only the suffix that might start an echo so
// normal SSE events can stream as soon as they arrive.
function withoutCredential(key) {
  const patterns = [...new Set([key, JSON.stringify(key).slice(1, -1)])].map(value => Buffer.from(value));
  let pending = Buffer.alloc(0);
  return new Transform({
    transform(chunk, _encoding, done) {
      const bytes = pending.length ? Buffer.concat([pending, chunk]) : chunk;
      let keep = 0;
      for (const pattern of patterns) {
        if (bytes.includes(pattern)) return done(new Error("Credential broker rejected provider response"));
        for (let len = Math.min(pattern.length - 1, bytes.length); len > keep; len--) {
          if (bytes.subarray(-len).equals(pattern.subarray(0, len))) {
            keep = len;
            break;
          }
        }
      }
      pending = keep ? Buffer.from(bytes.subarray(-keep)) : Buffer.alloc(0);
      done(null, bytes.subarray(0, bytes.length - keep));
    },
    flush(done) { done(null, pending); },
  });
}

// The request can select an entry but cannot supply its destination or headers.
export function createBroker(config, send = https.request) {
  const providers = entries(config);
  return createServer(async (req, res) => {
    try {
      const target = providers.get(req.url.slice(1));
      if (!target || req.headers["x-provider-target"] !== target.url) return deny(res, 403);
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        return res.end(JSON.stringify(target.models));
      }
      if (req.method !== "POST") return deny(res, 405);
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) return deny(res, 413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return deny(res, 400); }
      if (!body || typeof body !== "object" || Array.isArray(body)) return deny(res, 400);
      if (!target.models.includes(body.model)) return deny(res, 403);
      if (res.destroyed) return;
      const upstream = send(target.url, {
        method: "POST", agent: false, rejectUnauthorized: true,
        headers: { ...authHeaders(target), "content-type": "application/json", "accept-encoding": "identity",
          accept: body.stream === true ? "text/event-stream" : "application/json" },
      }, response => {
        const status = response.statusCode;
        const mime = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
        const encoding = response.headers["content-encoding"];
        if (status !== 200 || !["application/json", "text/event-stream"].includes(mime) ||
            (encoding && encoding !== "identity")) {
          response.destroy();
          return deny(res, status >= 400 && status <= 599 ? status : 502);
        }
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
        pipeline(response, withoutCredential(target.key), res, () => {});
      });
      res.once("close", () => upstream.destroy());
      upstream.on("error", () => deny(res, 502));
      upstream.end(JSON.stringify(body));
    } catch { deny(res, 502); }
  });
}

function readPrivateConfig(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o077)) throw invalid();
    return JSON.parse(readFileSync(fd, "utf8"));
  } finally { closeSync(fd); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const startupError = () => {
    console.error("Check the private broker configuration, file permissions and socket path.");
    process.exitCode = 1;
  };
  try {
    const [, , file, socket] = process.argv;
    if (!file || !socket?.startsWith("/")) throw invalid();
    const service = createBroker(readPrivateConfig(file));
    process.umask(0o117);
    service.once("error", startupError);
    service.listen(socket, () => {
      try { chmodSync(socket, 0o660); } catch { service.close(); startupError(); }
    });
  } catch { startupError(); }
}
