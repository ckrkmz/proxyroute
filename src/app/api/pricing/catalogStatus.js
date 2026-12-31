import { amount, count, modelId, providerId, rateNames, snapshotTimestamp, timestamp } from "./management.js";

const sources = ["models.dev", "litellm"];
const syncErrors = ["timeout", "network", "http", "invalid-data", "parse", "validation", "storage", "error"];
const sourceStatuses = ["idle", "ok", "not-modified", "updated", "unchanged", "degraded", "error"];
const conflictFields = [...rateNames, "tiers", "serviceTiers"];

function sourceMap(entries, project) {
  return Object.fromEntries(sources.flatMap(source => {
    const entry = entries?.[source];
    return entry ? [[source, project(entry)]] : [];
  }));
}

function errorCode(error) {
  if (error == null) return null;
  return syncErrors.includes(error) || (typeof error === "string" && /^http-[45]\d{2}$/.test(error))
    ? error : "error";
}

function sourceStatus(status) {
  return sourceStatuses.includes(status) ? status : null;
}

export function syncResult(result) {
  if (!["updated", "unchanged", "partial", "error"].includes(result?.status)) return null;
  return {
    status: result.status,
    models: count(result.models),
    providers: count(result.providers),
    bytes: count(result.bytes),
    pricedModels: count(result.pricedModels),
    pricedProviders: count(result.pricedProviders),
    sources: sourceMap(result.sources, entry => ({ status: sourceStatus(entry.status), error: errorCode(entry.error) })),
  };
}

function coverageLoss(loss) {
  if (!loss) return null;
  return {
    missing: count(loss.missing),
    incomplete: count(loss.incomplete),
    bulk: typeof loss.bulk === "boolean" ? loss.bulk : null,
    capabilitiesMissing: count(loss.capabilitiesMissing),
  };
}

function publicSource(entry) {
  return {
    running: entry.running === true,
    status: sourceStatus(entry.status),
    lastCheckedAt: timestamp(entry.lastCheckedAt),
    lastVerifiedAt: timestamp(entry.lastVerifiedAt),
    lastSyncedAt: timestamp(entry.lastSyncedAt),
    lastChangedAt: timestamp(entry.lastChangedAt),
    lastError: errorCode(entry.lastError),
    warning: entry.warning === "not-verified-24h" ? entry.warning : null,
    coverageLoss: coverageLoss(entry.coverageLoss),
    retryAt: timestamp(entry.retryAt),
  };
}

function publicConflicts(conflicts) {
  const details = Array.isArray(conflicts?.details) ? conflicts.details.slice(0, 50).flatMap(item => {
    const provider = providerId(item?.provider);
    const model = modelId(item?.model);
    if (!provider || !model) return [];
    const fields = conflictFields.filter(field => Array.isArray(item.fields) && item.fields.includes(field));
    const values = Object.fromEntries(rateNames.filter(field => fields.includes(field)).flatMap(field => {
      const litellm = amount(item.values?.[field]?.litellm);
      const modelsDev = amount(item.values?.[field]?.["models.dev"]);
      return litellm !== null && modelsDev !== null ? [[field, { litellm, "models.dev": modelsDev }]] : [];
    }));
    return [{ provider, model, fields, values }];
  }) : [];
  return { count: count(conflicts?.count), details };
}

export function syncState(state) {
  return {
    running: state.running === true,
    scheduled: typeof state.scheduled === "boolean" ? state.scheduled : null,
    lastSync: count(state.lastSync),
    lastError: errorCode(state.lastError),
    lastResult: syncResult(state.lastResult),
    fileVersion: count(state.fileVersion),
    intervalMs: count(state.intervalMs),
    sources: sourceMap(state.sources, publicSource),
    conflicts: publicConflicts(state.conflicts),
  };
}

function catalogInfo(source, sourceTimestamp = timestamp) {
  return source ? { syncedAt: sourceTimestamp(source.syncedAt), providers: count(source.providers) } : null;
}

export function pricingCatalog(catalog, state) {
  return {
    live: catalogInfo(catalog?.live),
    litellm: catalogInfo(catalog?.litellm),
    snapshot: catalogInfo(catalog?.snapshot, snapshotTimestamp),
    ...syncState(state),
  };
}
