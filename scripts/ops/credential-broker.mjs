import { createServer } from "node:http";
import https from "node:https";
import { chmodSync, readFileSync, statSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { pipeline } from "node:stream";

const alias = /^[a-zA-Z0-9_-]{1,64}$/;
const invalid = () => new Error("Invalid credential broker configuration");
function entries(config) {
  const map = new Map();
  for (const [id, item] of Object.entries(config)) {
    if (!alias.test(id) || !item || !Array.isArray(item.models) || !item.models.length ||
        !item.models.every(m => typeof m === "string" && m.length > 0) ||
        typeof item.key !== "string" || !/^[!-~]+$/.test(item.key)) throw invalid();
    const url = new URL(item.url);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
        !/\/(chat\/completions|responses)$/.test(url.pathname)) throw invalid();
    map.set(id, { ...item, url: url.href });
  }
  if (!map.size) throw invalid();
  return map;
}

function deny(res, status) {
  if (res.headersSent || res.destroyed) return res.destroy();
  res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify({ error: { message: "Credential broker request failed", status } }));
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
        if (size > 128 * 1024 ** 2) return deny(res, 413);
        chunks.push(chunk);
      }
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
      catch { return deny(res, 400); }
      if (!target.models.includes(body?.model)) return deny(res, 403);
      if (res.destroyed) return;
      const upstream = send(target.url, {
        method: "POST", agent: false, rejectUnauthorized: true,
        headers: { authorization: "Bearer " + target.key, "content-type": "application/json",
          accept: body.stream ? "text/event-stream" : "application/json" },
      }, response => {
        const status = response.statusCode;
        const mime = response.headers["content-type"]?.split(";")[0].trim().toLowerCase();
        if (status !== 200 || !["application/json", "text/event-stream"].includes(mime)) {
          response.destroy();
          return deny(res, status >= 400 && status <= 599 ? status : 502);
        }
        res.writeHead(200, { "Content-Type": mime, "Cache-Control": "no-store" });
        pipeline(response, res, () => {});
      });
      res.once("close", () => upstream.destroy());
      upstream.on("error", () => deny(res, 502));
      upstream.end(JSON.stringify(body));
    } catch { deny(res, 502); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [, , file, socket] = process.argv;
    if (!file || !socket?.startsWith("/") || (statSync(file).mode & 0o077)) throw invalid();
    const service = createBroker(JSON.parse(readFileSync(file, "utf8")));
    process.umask(0o117);
    service.listen(socket, () => chmodSync(socket, 0o660));
  } catch {
    console.error("Check the private broker configuration, file permissions and socket path.");
    process.exitCode = 1;
  }
}
