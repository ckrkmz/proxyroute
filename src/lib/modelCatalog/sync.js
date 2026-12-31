import { CATALOG_FILE, CATALOG_RAW_FILE, CATALOG_VERSION, invalidateCatalog } from "open-sse/providers/catalogOverride.js";
import { buildLiteLLMPricing } from "open-sse/providers/litellmPricing.js";
import { LITELLM_PRICING_FILE, PRICING_FILE, PRICING_VERSION, invalidatePricingCatalog } from "open-sse/providers/catalogPricingFile.js";
import { hasTokenUnit, isRate, isRecord, own, RATE_NAMES } from "open-sse/providers/pricingRates.js";
import {
  getCurrentTariffSnapshot, getTariffSourceState, recordTariffCheck, saveTariffSnapshot, tariffRatesEqual,
} from "@/lib/db/repos/tariffHistoryRepo.js";
import { statsEmitter } from "@/lib/db/repos/usageRepo.js";
import {
  SOURCE_URLS, SourceError, fetchSource, mergeCoverage, readJson, safeEtag, validProviders, withoutProvenance, writeAtomic,
} from "./sources.js";
import { buildModelsDev, bulkCapabilityLoss } from "./capabilities.js";

export { build, PROVIDER_ALIASES } from "./capabilities.js";

const MINUTE = 60_000;
const STALE_AFTER_MS = 24 * 60 * MINUTE;
const EARLY_INTERVAL_MS = 15 * MINUTE;
const STARTUP_DELAY_MS = MINUTE;
// Allow a minute for a running batch and another for this download.
export const SYNC_INTERVAL_MS = 58 * MINUTE;
const FILES = { "models.dev": PRICING_FILE, litellm: LITELLM_PRICING_FILE };
const SOURCES = Object.keys(SOURCE_URLS);
const CONFLICT_FIELDS = [...Object.keys(RATE_NAMES), "tiers", "serviceTiers"];

// Next can evaluate this module in separate instrumentation and route bundles.
const state = globalThis[Symbol.for("proxyroute.modelCatalogSync")] ??= {
  sources: Object.fromEntries(SOURCES.map(source => [source, {
    due: Infinity, startedAt: -Infinity, failures: 0, retryAt: 0, status: "idle",
  }])),
  started: false,
  timerAt: Infinity,
};

function jobsAllowed() {
  return !globalThis.__proxyRouteHandoff &&
    !["phase-production-build", "phase-export", "phase-static"].includes(process.env.NEXT_PHASE);
}

function enabled() {
  return process.env.MODEL_CATALOG_SYNC?.trim().toLowerCase() !== "off";
}

function setStoredStatus(entry, stored) {
  if (!stored) return;
  entry.checkedAt = stored.lastCheckedAt;
  entry.verifiedAt = stored.lastVerifiedAt;
  entry.syncedAt = stored.lastSyncedAt;
  entry.changedAt = stored.lastChangedAt;
  entry.lastError = stored.lastError;
  entry.loss = stored.coverageLoss ?? null;
  entry.partialPayload = stored.partialPayload ?? null;
  entry.status = entry.loss || stored.lastError === "validation" ? "degraded" : stored.status;
}

function readPricingFile(source) {
  const table = readJson(FILES[source]);
  return table?.source === source && table.v === PRICING_VERSION &&
    typeof table.syncedAt === "string" && Number.isFinite(Date.parse(table.syncedAt)) &&
    hasTokenUnit(table, "usd_per_million_tokens") && validProviders(table.providers) ? table : null;
}

function publishPricing(source, snapshot) {
  const { syncedAt, etag, contentHash, providers } = snapshot;
  if (!validProviders(providers)) throw new SourceError("storage");
  const table = { v: PRICING_VERSION, source, syncedAt, etag, contentHash, providers };
  if (JSON.stringify(readPricingFile(source)) !== JSON.stringify(table)) {
    writeAtomic(FILES[source], table);
    invalidatePricingCatalog();
  }
}

async function currentSnapshot(source) {
  return getCurrentTariffSnapshot(source, { includeVersions: true });
}

async function restoreSource(source) {
  const entry = state.sources[source];
  entry.table = readPricingFile(source);
  try {
    const [stored, snapshot] = await Promise.all([getTariffSourceState(source), currentSnapshot(source)]);
    setStoredStatus(entry, stored);
    if (stored?.lastCheckedAt) entry.startedAt = Date.parse(stored.lastCheckedAt);
    if (stored?.status === "error") {
      entry.failures = 1;
      entry.retryAt = entry.startedAt + EARLY_INTERVAL_MS;
      // Only resume the delay associated with this exact failed DB check.
      const retry = readJson(`${FILES[source]}.retry`);
      if (retry?.checkedAt === stored.lastCheckedAt && Number.isSafeInteger(retry.failures) && retry.failures > 0 &&
          Number.isSafeInteger(retry.retryAt) && retry.retryAt >= entry.retryAt &&
          retry.retryAt <= entry.startedAt + STALE_AFTER_MS + MINUTE) {
        entry.failures = retry.failures;
        entry.retryAt = retry.retryAt;
      }
    }
    if (snapshot) {
      // Compare future downloads to the authoritative snapshot even if its reader file cannot be repaired yet.
      entry.table = snapshot;
      publishPricing(source, snapshot);
    }
  } catch {
    entry.lastError = "storage";
    if (entry.status === "idle") entry.status = "error";
  }
}

function restoreSources() {
  state.restoring ??= Promise.all(SOURCES.map(restoreSource));
  return state.restoring;
}

function capabilityFilesMatch(etag) {
  const table = readJson(CATALOG_FILE);
  return table?.v === CATALOG_VERSION && (etag === undefined || table.etag === etag) &&
    isRecord(table.models) && isRecord(table.providers) && isRecord(readJson(CATALOG_RAW_FILE));
}

function priceConflicts() {
  const liteLLM = state.sources.litellm.table?.providers;
  const modelsDev = state.sources["models.dev"].table?.providers;
  const cached = state.conflicts;
  if (cached && cached.liteLLM === liteLLM && cached.modelsDev === modelsDev) return cached.result;
  const conflicts = [];
  let count = 0;
  // Compare exact, non-alias products on the same billing surface.
  const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_./:@~+\-]{0,199}$/;
  for (const [provider, rows] of Object.entries(liteLLM ?? {})) {
    const other = own(modelsDev, provider);
    if (!other) continue;
    for (const [model, rates] of Object.entries(rows)) {
      const comparison = own(other, model);
      if (!comparison || rates.aliasOf || comparison.aliasOf) continue;
      const fields = CONFLICT_FIELDS.filter(field =>
        rates[field] !== undefined && comparison[field] !== undefined &&
        !tariffRatesEqual(rates[field], comparison[field]));
      if (!fields.length) continue;
      count++;
      if (conflicts.length < 50 && safeId.test(provider) && safeId.test(model)) {
        const values = Object.fromEntries(fields.filter(field => isRate(rates[field]) && isRate(comparison[field]))
          .map(field => [field, { litellm: rates[field], "models.dev": comparison[field] }]));
        conflicts.push({ provider, model, fields, values });
      }
    }
  }
  const result = { count, details: conflicts };
  state.conflicts = { liteLLM, modelsDev, result };
  return result;
}

export function getSyncState() {
  const sources = Object.fromEntries(SOURCES.map(source => {
    const entry = state.sources[source];
    const lastVerifiedAt = entry.verifiedAt ?? null;
    return [source, {
      running: Boolean(entry.running),
      status: entry.status,
      lastCheckedAt: entry.checkedAt ?? null,
      lastVerifiedAt,
      lastSyncedAt: entry.syncedAt ?? entry.table?.syncedAt ?? null,
      lastChangedAt: entry.changedAt ?? null,
      lastError: entry.lastError ?? null,
      warning: lastVerifiedAt && Date.now() - Date.parse(lastVerifiedAt) < STALE_AFTER_MS ? null : "not-verified-24h",
      coverageLoss: entry.loss ?? null,
      retryAt: entry.retryAt > Date.now() ? new Date(entry.retryAt).toISOString() : null,
    }];
  }));
  const catalog = sources["models.dev"];
  const errors = Object.values(sources).map(source => source.lastError).filter(Boolean);
  return {
    running: Boolean(state.batch),
    scheduled: enabled(),
    lastSync: catalog.lastVerifiedAt ? Date.parse(catalog.lastVerifiedAt) : null,
    lastError: errors[0] ?? null,
    lastResult: state.lastResult ?? null,
    fileVersion: state.sources["models.dev"].fileVersion ?? null,
    url: SOURCE_URLS["models.dev"],
    intervalMs: SYNC_INTERVAL_MS,
    sources,
    conflicts: priceConflicts(),
  };
}

async function syncSource(source) {
  const entry = state.sources[source];
  entry.running = true;
  entry.startedAt = Date.now();
  let checkedAt;
  let rejectedLoss;
  try {
    // A damaged or older capability file needs a full models.dev response to rebuild it.
    const tag = safeEtag((entry.partialPayload ?? entry.table)?.etag);
    const capabilitiesCurrent = source === "models.dev" && capabilityFilesMatch(entry.partialPayload ? undefined : tag);
    if (capabilitiesCurrent) entry.fileVersion = CATALOG_VERSION;
    // A rejected payload has no trusted validator. Request a full recovery.
    const canCheckConditionally = !entry.loss || entry.partialPayload;
    const conditional = canCheckConditionally && (source !== "models.dev" || capabilitiesCurrent) ? tag : null;
    const result = await fetchSource(source, conditional);
    checkedAt = new Date().toISOString();
    let status;
    const current = result.unchanged ? await currentSnapshot(source) : null;
    if (current) {
      if (current.syncedAt !== entry.table?.syncedAt ||
          current.contentHash !== entry.table.contentHash || current.etag !== entry.table.etag) {
        throw new SourceError("storage");
      }
      const stored = await recordTariffCheck({ source, checkedAt, status: 304, etag: result.etag });
      const snapshot = await currentSnapshot(source);
      if (snapshot?.syncedAt !== current.syncedAt || snapshot.contentHash !== current.contentHash) {
        throw new SourceError("storage");
      }
      setStoredStatus(entry, stored);
      entry.table = snapshot;
      publishPricing(source, snapshot);
      status = "unchanged";
    } else {
      // The 304 bootstrap is only for legacy complete reader files.
      if (result.unchanged && entry.partialPayload) throw new SourceError("storage");
      const built = result.unchanged
        ? { providers: withoutProvenance(entry.table.providers) }
        : source === "models.dev" ? await buildModelsDev(result.raw, result.etag) : buildLiteLLMPricing(result.raw);
      const { providers, retained, loss } = mergeCoverage(entry.table?.providers, built.providers);
      const previousSlim = built.slim && readJson(CATALOG_RAW_FILE);
      const lostCapabilities = built.slim && bulkCapabilityLoss(previousSlim, built.slim);
      if (lostCapabilities || loss.bulk || !validProviders(built.providers) || !validProviders(providers)) {
        if (lostCapabilities) rejectedLoss = { ...loss, bulk: true, capabilitiesMissing: lostCapabilities };
        else if (retained.length) rejectedLoss = loss;
        throw new SourceError("validation");
      }
      const capabilities = built.capabilities?.(previousSlim, retained, capabilitiesCurrent);
      const applied = await saveTariffSnapshot({
        source, checkedAt, syncedAt: checkedAt, etag: result.etag,
        contentHash: result.contentHash ?? entry.table?.contentHash ?? null,
        providers: retained.length ? withoutProvenance(providers) : providers,
        retained, coverageLoss: retained.length ? loss : undefined,
      });
      if (!applied.applied) throw new SourceError("storage");
      setStoredStatus(entry, applied.state);
      const snapshot = await currentSnapshot(source);
      if (!snapshot || snapshot.syncedAt !== applied.state.lastSyncedAt) throw new SourceError("storage");
      entry.table = snapshot;
      publishPricing(source, snapshot);
      if (capabilities) {
        writeAtomic(CATALOG_RAW_FILE, capabilities.slim);
        writeAtomic(CATALOG_FILE, capabilities.table);
        invalidateCatalog();
        entry.fileVersion = CATALOG_VERSION;
      }
      status = result.unchanged ? "unchanged" : "updated";
    }
    entry.failures = 0;
    entry.retryAt = 0;
    entry.due = entry.startedAt + (entry.earlyRequested ? EARLY_INTERVAL_MS : SYNC_INTERVAL_MS);
    return { status: entry.loss ? "degraded" : status };
  } catch (error) {
    const safe = error instanceof SourceError ? error : new SourceError("storage");
    const httpStatus = Number.isInteger(safe.status) && safe.status >= 400 && safe.status <= 599 ? safe.status : undefined;
    entry.checkedAt = checkedAt ?? new Date().toISOString();
    entry.loss = rejectedLoss ?? entry.loss;
    entry.status = entry.loss || safe.code === "validation" ? "degraded" : "error";
    entry.lastError = httpStatus ? `http-${httpStatus}` : safe.code;
    entry.failures++;
    const backoff = Math.min(4 * 60 * MINUTE, EARLY_INTERVAL_MS * 2 ** (entry.failures - 1));
    entry.retryAt = Date.now() + Math.max(backoff, safe.retryAfter ?? 0);
    entry.due = entry.retryAt;
    // DB errors and upstream payloads must not appear in the admin status.
    try {
      const failed = await recordTariffCheck({
        source, checkedAt: entry.checkedAt, status: httpStatus, errorCode: safe.code, coverageLoss: rejectedLoss,
      });
      if (failed?.status === "error" && failed.lastCheckedAt === entry.checkedAt) {
        writeAtomic(`${FILES[source]}.retry`, {
          checkedAt: entry.checkedAt, retryAt: entry.retryAt, failures: entry.failures,
        });
      }
    } catch {
      // Keep the in-memory retry even when the local store is unavailable.
    }
    return { status: entry.status, error: entry.lastError };
  } finally {
    entry.running = false;
    entry.earlyRequested = false;
  }
}

function reconcileInBackground() {
  if (!jobsAllowed()) return;
  state.reconcileWanted = true;
  if (state.reconcileTimer || state.reconciling) return;
  const schedule = delay => {
    state.reconcileTimer = setTimeout(async () => {
      state.reconcileTimer = null;
      state.reconcileWanted = false;
      if (!jobsAllowed()) return;
      state.reconciling = true;
      try {
        const { reconcilePendingUsage } = await import("@/lib/db/repos/usageRepo.js");
        await reconcilePendingUsage();
      } catch {
        state.reconcileWanted = true;
        schedule(EARLY_INTERVAL_MS);
      } finally {
        state.reconciling = false;
        if (state.reconcileWanted && !state.reconcileTimer) schedule(0);
      }
    }, delay);
    state.reconcileTimer.unref?.();
  };
  schedule(0);
}

function refresh(sources) {
  if (!jobsAllowed()) return Promise.resolve(null);
  if (state.batch) return state.batch;
  state.batch = (async () => {
    await restoreSources();
    const results = Object.fromEntries(await Promise.all(sources.map(async source => [source, await syncSource(source)])));
    const values = Object.values(results);
    const status = values.every(result => result.error) ? "error"
      : values.some(result => result.error || result.status === "degraded") ? "partial"
      : values.some(result => result.status === "updated") ? "updated" : "unchanged";
    state.lastResult = { status, sources: results };
    return status === "error" ? null : state.lastResult;
  })().finally(() => {
    state.batch = null;
    reconcileInBackground();
    scheduleNext();
  });
  return state.batch;
}

// The admin action may run even when periodic syncing is disabled.
export function syncModelCatalog() {
  return refresh(SOURCES);
}

function scheduleNext() {
  if (!state.started || !enabled() || !jobsAllowed() || state.batch) return;
  const due = Math.min(...SOURCES.map(source => state.sources[source].due));
  if (state.timerAt === due) return;
  clearTimeout(state.timer);
  state.timerAt = due;
  state.timer = setTimeout(() => {
    state.timerAt = Infinity;
    const sources = SOURCES.filter(source => state.sources[source].due <= Date.now());
    if (sources.length) void refresh(sources);
    else scheduleNext();
  }, Math.max(0, due - Date.now()));
  state.timer.unref?.();
}

// Called by discovery and the parameterless usage event. Work happens on the scheduler's timer.
export function requestPricingRefresh() {
  if (!state.started || !enabled() || !jobsAllowed()) return;
  const now = Date.now();
  for (const source of SOURCES) {
    const entry = state.sources[source];
    if (entry.running) {
      entry.earlyRequested = true;
      continue;
    }
    const early = Math.max(now, entry.startedAt + EARLY_INTERVAL_MS, entry.retryAt);
    entry.due = Math.min(entry.due, early);
  }
  scheduleNext();
}

export async function startModelCatalogSync() {
  if (!jobsAllowed()) return;
  if (!enabled()) return restoreSources();
  state.starting ??= (async () => {
    await restoreSources();
    for (const source of SOURCES) {
      const entry = state.sources[source];
      if (!Number.isFinite(entry.due)) entry.due = Math.max(Date.now() + STARTUP_DELAY_MS, entry.retryAt);
    }
    state.started = true;
    statsEmitter.on("pricing:missing", requestPricingRefresh);
    reconcileInBackground();
    scheduleNext();
  })();
  return state.starting;
}
