// Which provider connections need a person: lost or rejected credentials ("auth")
// and connections whose last test failed ("error"). Rate-limit cooldowns and other
// transient lockouts heal on their own, so they are not counted. Disabled
// connections are ignored.
const AUTH_TYPES = new Set(["upstream_auth_error", "auth_missing", "token_refresh_failed", "token_expired"]);

export function connectionProblem(connection) {
  if (!connection || connection.isActive === false) return null;
  const status = connection.testStatus;
  const code = Number(connection.errorCode);
  if (status === "expired" || AUTH_TYPES.has(connection.lastErrorType)) return "auth";
  if ((status === "error" || status === "unavailable") && (code === 401 || code === 403)) return "auth";
  if (status === "error") return "error";
  return null;
}

export function summarizeProviderAttention(connections = []) {
  const byProvider = new Map();
  let auth = 0;
  let error = 0;
  for (const connection of connections) {
    const kind = connectionProblem(connection);
    if (!kind) continue;
    if (kind === "auth") auth += 1;
    else error += 1;
    const entry = byProvider.get(connection.provider) || { provider: connection.provider, auth: 0, error: 0 };
    entry[kind] += 1;
    byProvider.set(connection.provider, entry);
  }
  return { total: auth + error, auth, error, providers: [...byProvider.values()] };
}
