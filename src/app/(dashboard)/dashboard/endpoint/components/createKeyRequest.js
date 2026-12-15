export function createKeyRequest(fields, allowedConnections, blockedProviders = []) {
  const payload = { ...fields };
  if (allowedConnections.length) payload.allowedConnections = allowedConnections;
  if (blockedProviders.length) payload.blockedProviders = blockedProviders;

  return fetch("/api/keys", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
}
