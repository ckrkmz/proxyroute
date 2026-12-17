// Resolve only on the server at the point of use, never in the shared registry.
export function iflowClient(config) {
  const clientSecret = process.env.PROXYROUTE_IFLOW_CLIENT_SECRET?.trim();
  if (!clientSecret) throw new Error("iFlow OAuth requires PROXYROUTE_IFLOW_CLIENT_SECRET");
  return { ...config, clientId: process.env.PROXYROUTE_IFLOW_CLIENT_ID?.trim() || config.clientId, clientSecret };
}
