const http = require("http");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { pathToFileURL } = require("url");
const { observePeer, parseTrustedProxies, resolveClientIp, stripUntrustedForwarding } = require("./trusted-proxies.cjs");
const { validateDashboardStartup, validateSqliteRuntime, resolveH2cBodyLimit } = require("./startup-config.cjs");
const { validatePublicHost, ingressDecision, publicTimeoutMs, activePolicy, acquire } = require("./public-ingress.cjs");

const origCreate = http.createServer.bind(http);
const H2C_BODY_TIMEOUT_MS = 30_000;
const H2C_MAX_BUFFERING = 16;
let h2cBuffering = 0;

// Per-process secret proving x-pr-real-ip was stamped below rather than sent by the client.
// A bare `next start` / `next dev` never loads this file, so it cannot produce a matching
// header even though the env var is inherited by child processes. Named like x-pr-cli-token
// so the request-detail header sanitizer redacts it too.
const PEER_TOKEN = crypto.randomBytes(24).toString("hex");
process.env.PROXYROUTE_PEER_TOKEN = PEER_TOKEN;

// Docker translates a host loopback publication to the bridge gateway. This
// exception is only for cookie transport, never for local-only admin rights.
delete process.env.PROXYROUTE_DOCKER_PEER;
if (process.env.PROXYROUTE_DOCKER_LOOPBACK === "1" && process.platform === "linux") {
  try {
    const rows = fs.readFileSync("/proc/net/route", "utf8").trim().split("\n")
      .map(row => row.split(/\s+/)).filter(([, dest, gateway, flags]) =>
        dest === "00000000" && /^[a-fA-F0-9]{8}$/.test(gateway) && (parseInt(flags, 16) & 3) === 3);
    if (rows.length === 1) {
      const peer = Buffer.from(rows[0][2], "hex").reverse().join(".");
      if (/^(10\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.)/.test(peer)) process.env.PROXYROUTE_DOCKER_PEER = peer;
    }
  } catch { /* Unknown bridge: require HTTPS. */ }
}

let backgroundRefreshStarted = false;
let proxyConfig, trustedProxies;

function getTrustedProxies() {
  const config = process.env.TRUSTED_PROXIES || "";
  if (config !== proxyConfig) {
    proxyConfig = config;
    trustedProxies = parseTrustedProxies(config);
    if (trustedProxies.invalid.length) {
      console.warn("[startup] Ignoring invalid IP addresses or CIDRs in TRUSTED_PROXIES");
    }
  }
  return trustedProxies;
}

function startBackgroundTokenRefreshFromCustomServer() {
  if (backgroundRefreshStarted) return;
  backgroundRefreshStarted = true;
  // Prefer source path (repo / standalone that still has src). Fail-open if missing
  // — initializeApp also starts the same scheduler when the Next app boots.
  const modPath = path.join(__dirname, "src", "sse", "services", "backgroundTokenRefresh.js");
  import(pathToFileURL(modPath).href)
    .then((m) => {
      try {
        m.startBackgroundTokenRefresh();
      } catch (e) {
        console.error("[BackgroundTokenRefresh] start failed:", e && e.message ? e.message : e);
      }
      const stop = () => {
        try {
          m.stopBackgroundTokenRefresh();
        } catch {
          /* ignore */
        }
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
    })
    .catch((e) => {
      // Expected in published CLI standalone (src/ not on disk). App bootstrap covers it.
      if (process.env.DEBUG_BACKGROUND_TOKEN_REFRESH) {
        console.error("[BackgroundTokenRefresh] import failed:", e && e.message ? e.message : e);
      }
    });
}

// Wrap Next standalone HTTP server: derive client IP from the TCP socket
// (unspoofable) and strip client-supplied forwarding headers so downstream
// rate-limiting keys on the real peer address instead of attacker-controlled XFF.
http.createServer = (...args) => {
  const handler = args.find((a) => typeof a === "function");
  const rest = args.filter((a) => typeof a !== "function");
  if (!handler) return origCreate(...args);
  const wrapped = (req, res) => {
    if (globalThis.__proxyRouteHandoff && (req.method !== "GET" || req.url !== "/api/health")) {
      res.writeHead(503, { "Retry-After": "2" });
      res.end("Update in progress");
      return;
    }
    const socketIp = req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : "";
    const xff = req.headers["x-forwarded-for"];
    const viaProxy = ["forwarded", "x-forwarded-for", "x-real-ip", "x-forwarded-host", "x-forwarded-proto"]
      .some((header) => req.headers[header] !== undefined);
    if (process.env.PROXYROUTE_PUBLIC_HOST) {
      const status = ingressDecision(process.env.PROXYROUTE_PUBLIC_HOST, req, viaProxy);
      if (status) {
        res.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json",
          "X-Request-Id": crypto.randomUUID(), Connection: "close" });
        res.end(JSON.stringify({ error: status === 401 ? "API key required" : status === 413 ? "Body exceeds size limit" : "Not available" }));
        return;
      }
      if (viaProxy) {
        const release = acquire(xff, activePolicy());
        if (!release) {
          res.writeHead(429, { "Retry-After": "1", "Content-Type": "application/json", "Cache-Control": "no-store", Connection: "close" });
          res.end(JSON.stringify({ error: "Public API capacity exceeded" }));
          return;
        }
        res.once("close", release);
        const deadline = publicTimeoutMs(process.env);
        if (deadline) {
          const timer = setTimeout(() => res.destroy(), deadline);
          res.once("close", () => clearTimeout(timer));
        }
      }
    }
    observePeer(socketIp, viaProxy, getTrustedProxies());
    const ip = resolveClientIp(socketIp, xff, getTrustedProxies(), {
      realIp: req.headers["x-real-ip"],
      hasForwarding: viaProxy,
    });
    stripUntrustedForwarding(req.headers, socketIp, getTrustedProxies());
    delete req.headers["x-pr-real-ip"];
    delete req.headers["x-forwarded-for"];
    delete req.headers["x-real-ip"];
    delete req.headers["x-pr-via-proxy"];
    delete req.headers["x-pr-peer-token"];
    req.headers["x-pr-socket-ip"] = socketIp; // Audit always records the TCP peer, even behind a local proxy.
    if (ip) req.headers["x-pr-real-ip"] = ip;
    req.headers["x-pr-peer-token"] = PEER_TOKEN;
    if (viaProxy) req.headers["x-pr-via-proxy"] = "1";
    return handler(req, res);
  };
  const server = origCreate(...rest, wrapped);
  if (require.main === module) {
    const listen = server.listen;
    server.listen = function (port, hostname, ...args) {
      // Next calls listen(port, hostname) before initializing instrumentation.
      const bindHost = (typeof hostname === "string" && hostname) || "0.0.0.0";
      try {
        validateDashboardStartup(bindHost, process.env.JWT_SECRET);
        if (process.env.PROXYROUTE_PUBLIC_HOST) {
          validatePublicHost(process.env.PROXYROUTE_PUBLIC_HOST, bindHost, process.env);
        }
      } catch (error) {
        fs.writeSync(2, `[startup] Fatal configuration error: ${error.message} Exiting (1)\n`);
        process.exit(1);
      }
      process.env.PROXYROUTE_BIND_HOST = bindHost;
      return listen.call(this, port, hostname, ...args);
    };
  }
  server.once("listening", () => {
    startBackgroundTokenRefreshFromCustomServer();
  });
  const origEmit = server.emit;
  // JBR 25 sends h2c upgrades that the HTTP/1.1 server would otherwise close.
  server.emit = function (event, ...eventArgs) {
    const [req, socket, head] = eventArgs;
    if (process.env.PROXYROUTE_PUBLIC_HOST && (event === "upgrade" || event === "connect")) {
      socket.destroy();
      return true;
    }
    if (event !== "upgrade" || String(req.headers.upgrade || "").toLowerCase() !== "h2c") {
      return origEmit.call(this, event, ...eventArgs);
    }

    const contentLength = Number(req.headers["content-length"] || 0);
    const bodyLimit = resolveH2cBodyLimit();
    // This path replays a fixed length body; it cannot decode chunked framing.
    if (req.headers["transfer-encoding"] || !Number.isSafeInteger(contentLength) ||
        contentLength < 0 || contentLength > bodyLimit || head.length > bodyLimit ||
        (contentLength > 0 && h2cBuffering >= H2C_MAX_BUFFERING)) {
      socket.destroy();
      return true;
    }
    delete req.headers.upgrade;
    delete req.headers["http2-settings"];
    req.headers.connection = "close";

    let reserved = contentLength > 0;
    if (reserved) h2cBuffering++;
    const release = () => {
      if (!reserved) return;
      reserved = false;
      h2cBuffering--;
    };

    const chunks = [head.subarray(0, contentLength)];
    let received = chunks[0].length;
    const serve = () => {
      // Replay the upgraded request through the existing HTTP/1.1 handler.
      const replay = new http.IncomingMessage(socket);
      Object.assign(replay, { method: req.method, url: req.url, headers: req.headers, complete: true });
      if (received) replay.push(Buffer.concat(chunks, received));
      chunks.length = 0;
      replay.push(null);
      const res = new http.ServerResponse(replay);
      res.shouldKeepAlive = false;
      res.assignSocket(socket);
      res.once("finish", () => socket.end());
      if (reserved) {
        replay.once("end", release);
        socket.once("close", release);
      }
      Promise.resolve().then(() => wrapped(replay, res)).catch((error) => {
        console.error("Failed to downgrade h2c request", error);
        socket.destroy();
      }).finally(() => {
        replay.off("end", release);
        socket.off("close", release);
        release();
      });
    };
    if (received === contentLength) serve();
    else {
      const timer = setTimeout(discard, H2C_BODY_TIMEOUT_MS);
      function cleanup() {
        clearTimeout(timer);
        socket.off("data", readBody);
        socket.off("close", closed);
        socket.off("end", discard);
        socket.off("error", discard);
      }
      function closed() {
        cleanup();
        release();
      }
      function discard() {
        closed();
        socket.destroy();
      }
      function readBody(chunk) {
        if (received + chunk.length > bodyLimit) return discard();
        const data = chunk.subarray(0, contentLength - received);
        chunks.push(data);
        received += data.length;
        if (received < contentLength) return;
        cleanup();
        serve();
      }
      socket.on("data", readBody);
      socket.once("close", closed);
      socket.once("end", discard);
      socket.once("error", discard);
      socket.resume();
    }
    return true;
  };
  return server;
};

if (require.main === module) {
  try { validateSqliteRuntime(); }
  catch (error) {
    fs.writeSync(2, `[startup] ${error.message} Exiting (1)\n`);
    process.exit(1);
  }
  const standalone = path.join(__dirname, "server.js");
  if (fs.existsSync(standalone)) {
    require(standalone);
  } else {
    // Repo checkout has no standalone build next to us. `next start` builds its HTTP
    // server in-process, so the wrapper above still sanitizes every request.
    const nextBin = require.resolve("next/dist/bin/next");
    const nextEnv = require.resolve("@next/env", { paths: [path.dirname(nextBin)] });
    require(nextEnv).loadEnvConfig(process.cwd(), false);
    const args = process.argv.slice(2);
    if (process.env.HOSTNAME && !args.some(arg => /^(?:-H|--hostname)(?:=|$)/.test(arg) || arg.startsWith("-H"))) {
      args.unshift("--hostname", process.env.HOSTNAME);
    }
    process.argv = [process.argv[0], nextBin, "start", ...args];
    require(nextBin);
  }
}
