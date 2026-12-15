export function getLocalDateKey(timestamp) {
  const d = timestamp ? new Date(timestamp) : new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function usageDailyKeys({ provider, model, connectionId, apiKey, endpoint }) {
  const key = apiKey && typeof apiKey === "string" ? apiKey : "local-no-key";
  return {
    byProvider: provider,
    byModel: provider ? `${model}|${provider}` : model,
    byAccount: connectionId,
    byApiKey: `${key}|${model}|${provider || "unknown"}`,
    byEndpoint: `${endpoint || "Unknown"}|${model}|${provider || "unknown"}`,
  };
}
