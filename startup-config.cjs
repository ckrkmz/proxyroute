const { isLoopbackIp } = require("./trusted-proxies.cjs");

function parseBodyLimit(value, fallback) {
  const match = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb)?$/i.exec(value?.trim() || "");
  const units = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };
  const bytes = match && Math.floor(Number(match[1]) * units[match[2]?.toLowerCase() || "b"]);
  return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : fallback;
}

function resolveProxyBodyLimit(value = process.env.PROXYROUTE_PROXY_CLIENT_MAX_BODY_SIZE) {
  return parseBodyLimit(value, 128 * 1024 ** 2);
}

function resolveH2cBodyLimit(value = process.env.PROXYROUTE_H2C_MAX_BODY_SIZE) {
  return Math.min(parseBodyLimit(value, 1024 ** 2), resolveProxyBodyLimit());
}

function hasConfiguredJwtSecret(secret) {
  const value = secret?.trim().toLowerCase();
  return Boolean(value) && value !== "change-me-to-a-long-random-secret";
}

function validateDashboardStartup(host, secret) {
  const name = host?.trim().toLowerCase();
  if (name === "localhost" || isLoopbackIp(name)) return;
  if (!hasConfiguredJwtSecret(secret)) {
    throw new Error("JWT_SECRET must be set to a long, random value when the server listens on a non-loopback address.");
  }
}

module.exports = { parseBodyLimit, hasConfiguredJwtSecret, validateDashboardStartup, resolveProxyBodyLimit, resolveH2cBodyLimit };
