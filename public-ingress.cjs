const { isLoopbackIp, normalizeIp } = require("./trusted-proxies.cjs");
const PUBLIC_BODY_BYTES = 8 * 1024 ** 2;

function publicTimeoutMs(env) {
  const seconds = Number(env.PROXYROUTE_PUBLIC_TIMEOUT_SECONDS ?? 300);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
    throw new Error("PROXYROUTE_PUBLIC_TIMEOUT_SECONDS must be an integer from 1 to 300.");
  }
  return seconds * 1000;
}

// Applied to the original request target before Next.js normalizes or rewrites it.
const publicRoutes = new Set([
  "GET /v1/models",
  "POST /v1/chat/completions",
  "POST /v1/responses",
  "POST /v1/messages",
]);
const localAuthority = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?$/i;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

function validatePublicHost(host, bind, env) {
  publicTimeoutMs(env);
  if (!host || host.length > 253 || !dnsName.test(host) || host.endsWith(".localhost")) {
    throw new Error("PROXYROUTE_PUBLIC_HOST must be a lowercase DNS name without a scheme, port or path.");
  }
  if (!isLoopbackIp(bind) || env.TRUSTED_PROXIES?.trim()) {
    throw new Error("Public API mode requires HOSTNAME=127.0.0.1 and a local TLS proxy; unset TRUSTED_PROXIES.");
  }
  if (!env.JWT_SECRET || env.JWT_SECRET.trim().length < 32 || env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("Public API mode requires a strong JWT_SECRET (at least 32 characters) and TLS verification.");
  }
}

function publicPolicyError(settings) {
  if (settings.requireLogin !== true || settings.requireApiKey !== true) {
    return "Enable dashboard login and API key enforcement before enabling the public API.";
  }
  if (settings.tunnelEnabled || settings.tailscaleEnabled || settings.mitmEnabled) {
    return "Disable automatic tunnels and desktop interception before enabling the public API.";
  }
  if (Date.parse(settings.debugBodyLoggingUntil) > Date.now()) {
    return "Turn off request body capture before enabling the public API.";
  }
  return null;
}

function ingressDecision(host, req, forwarded) {
  if (!isLoopbackIp(req.socket?.remoteAddress)) return 403;
  const h = req.headers;
  if (!forwarded && localAuthority.test(h.host)) return 0;
  if (h.host !== host || h["x-forwarded-proto"] !== "https" ||
      h["x-forwarded-host"] !== host || !normalizeIp(h["x-forwarded-for"])) return 403;
  if (!publicRoutes.has(req.method + " " + req.url)) return 404;
  if (req.method === "GET" && (h["transfer-encoding"] || Number(h["content-length"]) > 0)) return 413;
  if (Number(h["content-length"]) > PUBLIC_BODY_BYTES) return 413;
  // Public traffic never inherits a management session or a local CLI identity.
  delete h.cookie;
  delete h["x-pr-cli-token"];
  if (!h.authorization && !h["x-api-key"]) return 401;
  return 0;
}

module.exports = { validatePublicHost, publicPolicyError, ingressDecision, publicTimeoutMs, PUBLIC_BODY_BYTES };
