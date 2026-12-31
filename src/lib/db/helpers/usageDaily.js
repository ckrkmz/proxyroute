export function getLocalDateKey(timestamp) {
  const d = timestamp == null ? new Date() : new Date(timestamp);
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

export function hasDailyCostCoverage(counter) {
  return Number.isSafeInteger(counter?.unknownCosts) && Number.isSafeInteger(counter?.pendingCosts) &&
    counter.pendingCosts >= 0 && counter.unknownCosts >= counter.pendingCosts;
}

// Return the number of invalid aggregates without mutating any counter on failure.
export function settleDailyUsageCost(day, entry, delta, countedPending) {
  if (!day || !Number.isFinite(delta)) return 1;
  const counters = [day];
  for (const [dimension, key] of Object.entries(usageDailyKeys(entry))) {
    if (!key && (dimension === "byProvider" || dimension === "byAccount")) continue;
    const group = day[dimension];
    counters.push(group && Object.hasOwn(group, key) ? group[key] : null);
  }
  const invalid = counters.filter(counter => !Number.isFinite(counter?.cost) || counter.cost < 0 ||
    !Number.isFinite(counter.cost + delta) || counter.cost + delta < 0 ||
    (countedPending && (!hasDailyCostCoverage(counter) || counter.pendingCosts === 0))).length;
  if (invalid) return invalid;
  for (const counter of counters) {
    counter.cost += delta;
    if (countedPending) {
      counter.unknownCosts--;
      counter.pendingCosts--;
    }
  }
  return 0;
}
