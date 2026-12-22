const { isLoopbackIp, normalizeIp } = require("./trusted-proxies.cjs");
// 0 turns a limit off. This is also the policy of public installations that predate the defaults.
const unlimited = Object.freeze({
  enabled: true, defaultOutput: 0, maxOutput: 0, bodyMiB: 0, seconds: 0,
  rate: 0, ipRate: 0, slots: 0, ipSlots: 0,
});
// Rationale for each value: docs/INSTALL.md#public-api-limits. Output stays uncapped because a
// maximum truncates long answers and rejects smart/fusion combos; key quotas bound usage instead.
// Keep the field names: older releases refuse to start with a policy that has unknown fields.
const defaults = Object.freeze({
  ...unlimited, bodyMiB: 64, seconds: 14400, rate: 100, ipRate: 20, slots: 128, ipSlots: 32,
});
const protections = ["bodyMiB", "seconds", "rate", "ipRate", "slots", "ipSlots"];
const bounds = {
  defaultOutput: 2000000, maxOutput: 2000000, bodyMiB: 128,
  seconds: 86400, rate: 1000000, ipRate: 1000000, slots: 100000, ipSlots: 100000,
};
function validatePolicy(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(k => !Object.hasOwn(defaults, k))) throw new Error("Invalid public policy");
  const result = {};
  for (const key of Object.keys(defaults)) {
    const v = input[key];
    if (bounds[key] ? !Number.isSafeInteger(v) || v < 0 || v > bounds[key] : typeof v !== "boolean")
      throw new Error("Invalid setting: " + key);
    result[key] = v;
  }
  if (result.maxOutput && result.defaultOutput > result.maxOutput) throw new Error("Default output exceeds maximum");
  return Object.freeze(result);
}
// Shared by the standalone server and Next's separately bundled route handlers.
function activePolicy() { return globalThis.__prIngressPolicy || defaults; }
function activate(policy) { globalThis.__prIngressPolicy = validatePolicy(policy || defaults); }

function capacity() {
  const clients = new Map();
  const total = { active: 0 };
  let sweep = 0;
  function available(bucket, rate, now) {
    if (!rate) return Infinity;
    const burst = rate * 2;
    return bucket.rate === rate ? Math.min(burst, bucket.tokens + Math.max(0, now - bucket.last) * rate / 1000) : burst;
  }
  return (ip, policy, now = Date.now()) => {
    if (!policy.rate && !policy.ipRate && !policy.slots && !policy.ipSlots) return () => {};
    if (now >= sweep) {
      for (const [key, value] of clients) if (!value.active && value.seen < now - 60000) clients.delete(key);
      sweep = now + 10000;
    }
    if (policy.slots && total.active >= policy.slots) return null;
    const trackClient = policy.ipRate || policy.ipSlots;
    if (trackClient) ip = normalizeIp(ip);
    const client = clients.get(ip) || { active: 0 };
    if (trackClient) {
      if (!clients.has(ip) && clients.size >= 65536) return null;
      client.seen = now;
      clients.set(ip, client);
    }
    if (policy.ipSlots && client.active >= policy.ipSlots) return null;
    const perIp = available(client, policy.ipRate, now);
    const overall = available(total, policy.rate, now);
    if (perIp < 1 || overall < 1) return null;
    if (policy.ipRate) Object.assign(client, { rate: policy.ipRate, tokens: perIp - 1, last: now });
    if (policy.rate) Object.assign(total, { rate: policy.rate, tokens: overall - 1, last: now });
    client.active++;
    total.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      client.active--;
      total.active--;
    };
  };
}
const acquire = capacity();

function missingProtections(policy, env = {}) {
  const effective = { ...policy, seconds: Number(env.PROXYROUTE_PUBLIC_TIMEOUT_SECONDS || policy.seconds) };
  return protections.filter(name => !effective[name]);
}

function publicTimeoutMs(env) {
  const seconds = Number(env.PROXYROUTE_PUBLIC_TIMEOUT_SECONDS || activePolicy().seconds);
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 86400) {
    throw new Error("PROXYROUTE_PUBLIC_TIMEOUT_SECONDS must be an integer from 0 to 86400.");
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
  if (!activePolicy().enabled || !publicRoutes.has(req.method + " " + req.url)) return 404;
  if (req.method === "GET" && (h["transfer-encoding"] || Number(h["content-length"]) > 0)) return 413;
  if (activePolicy().bodyMiB && Number(h["content-length"]) > activePolicy().bodyMiB * 1024 ** 2) return 413;
  // Public traffic never inherits a management session or a local CLI identity.
  delete h.cookie;
  delete h["x-pr-cli-token"];
  if (!h.authorization && !h["x-api-key"]) return 401;
  return 0;
}

module.exports = { defaults, unlimited, missingProtections, bounds, validatePolicy, activePolicy, activate, capacity, acquire, validatePublicHost, publicPolicyError, ingressDecision, publicTimeoutMs };
