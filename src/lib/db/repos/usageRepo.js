import { getUsageTariffAt } from "./pricingRepo.js";
import { priceUsageEntry, REQUEST_TARIFF_BASIS, usageMeasurement, usagePricingBasis } from "./usagePricing.js";
import { resolveUsageTariff } from "open-sse/providers/usageTariff.js";
import { reconcilePendingUsage as reconcileUsage } from "./pendingUsage.js";
import { usageTrace } from "../../observability/requestContext.js";
import { decryptKey } from "../helpers/keyEncryption.js";
import { fingerprint, usageIdentity } from "../helpers/usageFingerprint.js";
import { EventEmitter } from "events";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getMeta, setMeta } from "../helpers/metaStore.js";
import { getLocalDateKey, hasDailyCostCoverage, usageDailyKeys } from "../helpers/usageDaily.js";
import { costCoverageColumns, measuredUsageColumns, rangeFilter, usageKind } from "./usageReportSql.js";
import { localCalendarBounds, parseUsageRange, usageCalendarDays } from "../../usage/range.js";
import { publicModelFields } from "../../usage/modelDisplay.js";

// Fingerprints are attribution identifiers, never accepted as credentials.
const storedIdentity = value => usageIdentity(value) ?? "local-no-key";

function maskApiKey(key) {
  if (!key || typeof key !== "string") return null;
  const trimmed = key.trim();
  if (trimmed.length <= 12) return trimmed.charAt(0) + "***";
  // Keep the tail: keys sharing a machine-id prefix (team keys) must not collide.
  return trimmed.slice(0, 8) + "***" + trimmed.slice(-4);
}

const RING_CAP = 50;
const CONN_CACHE_TTL_MS = 30 * 1000;
const LIVE_PERIODS = new Set(["1h", "24h", "today"]);
const COVERAGE_FIELDS = ["partialUsage", "inputUnreported", "outputUnreported", "usageUnreported", "unknownCosts", "pendingCosts"];
const measuredUsageWithKind = `${measuredUsageColumns}, ${usageKind} AS usageKind`;
const measuredUsageWithCostCoverage = `${measuredUsageWithKind}, ${costCoverageColumns}`;

// In-memory state shared across Next.js modules
if (!global._pendingRequests) global._pendingRequests = { byModel: {}, byAccount: {} };
if (!global._lastErrorProvider) global._lastErrorProvider = { provider: "", ts: 0 };
if (!global._statsEmitter) {
  global._statsEmitter = new EventEmitter();
  global._statsEmitter.setMaxListeners(50);
}
if (!global._recentRing) global._recentRing = { items: [], initialized: false };
if (!global._connectionMapCache) global._connectionMapCache = { map: {}, ts: 0 };
if (!global._statsEmitTimers) global._statsEmitTimers = { pending: null, update: null };

const pendingRequests = global._pendingRequests;
const lastErrorProvider = global._lastErrorProvider;
const recentRing = global._recentRing;
const connCache = global._connectionMapCache;
const statsEmitTimers = global._statsEmitTimers;

export const statsEmitter = global._statsEmitter;
export { getPendingUsageEstimate, getPendingUsageModels } from "./pendingUsage.js";

export async function reconcilePendingUsage(options) {
  const progress = await reconcileUsage(options);
  if (progress.reconciled) scheduleStatsEvent("update", 250);
  return progress;
}

function scheduleStatsEvent(event, delayMs = 150) {
  const key = event === "update" ? "update" : "pending";
  if (statsEmitTimers[key]) return;
  statsEmitTimers[key] = setTimeout(() => {
    statsEmitTimers[key] = null;
    statsEmitter.emit(event);
  }, delayMs);
  statsEmitTimers[key]?.unref?.();
}

function addUsageCoverage(counter, values) {
  for (const field of COVERAGE_FIELDS) {
    counter[field] = (counter[field] ?? 0) + (values[field] ?? 0);
  }
  if (values.costCoverageIncomplete) counter.costCoverageIncomplete = true;
}

function initializeDailyCostCoverage(counter) {
  if (hasDailyCostCoverage(counter)) return;
  // Legacy aggregates have no evidence about which requests had known costs.
  counter.unknownCosts = 0;
  counter.pendingCosts = 0;
  counter.costCoverageIncomplete = true;
}

function mergeDailyUsageCounters(counter, summary) {
  initializeDailyCostCoverage(summary);
  mergeUsageCounters(counter, summary);
}

function mergeUsageCounters(counter, values) {
  // Stats clients expect numeric totals. Coverage counts identify unavailable measurements.
  for (const field of ["requests", "promptTokens", "completionTokens", "cachedTokens", "cost"]) {
    counter[field] = (counter[field] ?? 0) + (values[field] ?? 0);
  }
  addUsageCoverage(counter, values);
}

function accumulateUsage(counter, values) {
  counter.requests = (counter.requests || 0) + 1;
  counter.cost = (counter.cost || 0) + values.cost;
  for (const field of ["promptTokens", "completionTokens", "cachedTokens", "reasoningTokens", "cacheWrittenTokens", "cacheWritten1h"]) {
    counter[field] = values[field] == null ? counter[field] ?? null : (counter[field] ?? 0) + values[field];
  }
  addUsageCoverage(counter, values);
  if (values.meta) Object.assign(counter, values.meta);
}

function addToCounter(target, key, values) {
  if (Object.hasOwn(target, key)) initializeDailyCostCoverage(target[key]);
  else Object.defineProperty(target, key, {
    value: {},
    enumerable: true, writable: true, configurable: true,
  });
  accumulateUsage(target[key], values);
}

function measuredUsageValues({
  inputTokens, outputTokens, cachedTokens, reasoningTokens, cacheWrittenTokens, cacheWritten1h, unknownCosts, pendingCosts,
}, kind) {
  const details = { cachedTokens, reasoningTokens, cacheWrittenTokens, cacheWritten1h };
  const unmeasured = inputTokens === null && outputTokens === null && Object.values(details).every(value => value === null);
  return {
    ...details, promptTokens: inputTokens, completionTokens: outputTokens,
    partialUsage: Number(!unmeasured && kind === "partial"),
    inputUnreported: Number(inputTokens === null), outputUnreported: Number(outputTokens === null),
    usageUnreported: Number(unmeasured),
    unknownCosts, pendingCosts,
  };
}

function aggregateEntryToDay(day, entry, measured) {
  const vals = { ...measuredUsageValues(measured, entry.meta.usageKind), cost: entry.cost };
  accumulateUsage(day, vals);

  day.byProvider ||= {};
  day.byModel ||= {};
  day.byAccount ||= {};
  day.byApiKey ||= {};
  day.byEndpoint ||= {};

  const keys = usageDailyKeys(entry);
  if (entry.provider) addToCounter(day.byProvider, keys.byProvider, vals);

  addToCounter(day.byModel, keys.byModel, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });

  if (entry.connectionId) {
    addToCounter(day.byAccount, keys.byAccount, { ...vals, meta: { rawModel: entry.model, provider: entry.provider } });
  }

  addToCounter(day.byApiKey, keys.byApiKey, { ...vals, meta: { rawModel: entry.model, provider: entry.provider, apiKey: entry.apiKey || null } });

  const endpoint = entry.endpoint || "Unknown";
  addToCounter(day.byEndpoint, keys.byEndpoint, { ...vals, meta: { endpoint, rawModel: entry.model, provider: entry.provider } });
}

function pushToRing(entry) {
  recentRing.items.push(entry);
  if (recentRing.items.length > RING_CAP) {
    recentRing.items = recentRing.items.slice(-RING_CAP);
  }
}

async function getConnectionMapCached() {
  if (Date.now() - connCache.ts < CONN_CACHE_TTL_MS) return connCache.map;
  try {
    const { getProviderConnections } = await import("./connectionsRepo.js");
    const all = await getProviderConnections();
    const map = {};
    for (const c of all) map[c.id] = c.name || c.email || c.id;
    connCache.map = map;
    connCache.ts = Date.now();
  } catch {}
  return connCache.map;
}

async function ensureRingInitialized() {
  if (recentRing.initialized) return;
  try {
    const db = await getAdapter();
    if (recentRing.initialized) return;
    recentRing.items = loadRecentRequests(db, RING_CAP).reverse();
    recentRing.initialized = true;
  } catch {}
}

function recentRequest(entry, measured = entry) {
  const kind = entry.meta?.usageKind ?? entry.usageKind;
  return {
    timestamp: entry.timestamp, model: entry.model, provider: entry.provider || "",
    promptTokens: measured.inputTokens, completionTokens: measured.outputTokens,
    usageKind: ["reported", "partial", "missing", "estimated", "unknown"].includes(kind) ? kind : null,
    reasoningTokens: measured.reasoningTokens, cachedTokens: measured.cachedTokens, status: entry.status || "ok",
  };
}

function loadRecentRequests(db, limit) {
  const rows = db.all(`SELECT timestamp, provider, model, status, ${measuredUsageWithKind}
    FROM usageHistory ORDER BY id DESC LIMIT ?`, [limit]);
  return rows.map(row => recentRequest(row));
}

function summarizeRecentRequests(rows) {
  const seen = new Set();
  return rows.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp))
    .filter(row => {
      const minute = row.timestamp?.slice(0, 16);
      const key = JSON.stringify([row.model, row.provider, row.promptTokens, row.completionTokens, row.usageKind, row.status, minute]);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 20);
}

export function getPendingCount(connectionId) {
  return Object.values(pendingRequests.byAccount[connectionId] || {}).reduce((sum, n) => sum + n, 0);
}

export function trackPendingRequest(model, provider, connectionId, started, error = false) {
  const modelKey = provider ? `${model} (${provider})` : model;

  if (!pendingRequests.byModel[modelKey]) pendingRequests.byModel[modelKey] = 0;
  pendingRequests.byModel[modelKey] = Math.max(0, pendingRequests.byModel[modelKey] + (started ? 1 : -1));
  if (pendingRequests.byModel[modelKey] === 0) delete pendingRequests.byModel[modelKey];

  if (connectionId) {
    if (!pendingRequests.byAccount[connectionId]) pendingRequests.byAccount[connectionId] = {};
    if (!pendingRequests.byAccount[connectionId][modelKey]) pendingRequests.byAccount[connectionId][modelKey] = 0;
    pendingRequests.byAccount[connectionId][modelKey] = Math.max(0, pendingRequests.byAccount[connectionId][modelKey] + (started ? 1 : -1));
    if (pendingRequests.byAccount[connectionId][modelKey] === 0) {
      delete pendingRequests.byAccount[connectionId][modelKey];
      if (Object.keys(pendingRequests.byAccount[connectionId]).length === 0) {
        delete pendingRequests.byAccount[connectionId];
      }
    }
  }

  if (!started && error && provider) {
    lastErrorProvider.provider = provider.toLowerCase();
    lastErrorProvider.ts = Date.now();
  }

  // [PENDING] console line removed; lifecycle is visible via "▶" and "📊 done" lines
  scheduleStatsEvent("pending");
}

export async function getActiveRequests() {
  const activeRequests = [];
  const connectionMap = await getConnectionMapCached();

  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  await ensureRingInitialized();
  const recentRequests = summarizeRecentRequests([...recentRing.items].reverse());

  const errorProvider = (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "";
  return { activeRequests, recentRequests, errorProvider };
}

export async function saveRequestUsage(entry) {
  entry = usageTrace(entry);
  try {
    const db = await getAdapter();

    entry = { ...entry, apiKey: entry.apiKey ? fingerprint(entry.apiKey) : null };
    if (!entry.timestamp) entry.timestamp = new Date().toISOString();

    const tokens = entry.tokens || {};
    const promptTokens = tokens.prompt_tokens ?? tokens.input_tokens ?? 0;
    const completionTokens = tokens.completion_tokens ?? tokens.output_tokens ?? 0;

    let recentEntry;

    // All 3 writes (history insert, daily upsert, lifetime counter) in ONE transaction.
    db.transaction(() => {
      // Acquire the SQLite writer lock before reading duplicates and tariffs.
      db.run("INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', '0') ON CONFLICT(key) DO NOTHING");
      const existing = db.get(
        `SELECT id, endpoint FROM usageHistory
         WHERE requestId IS ? AND timestamp = ?
           AND COALESCE(provider, '') = COALESCE(?, '')
           AND COALESCE(model, '') = COALESCE(?, '')
           AND COALESCE(connectionId, '') = COALESCE(?, '')
           AND COALESCE(apiKey, '') = COALESCE(?, '')
           AND promptTokens = ?
           AND completionTokens = ?
         ORDER BY id DESC LIMIT 1`,
        [
          entry.requestId ?? null, entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null,
          promptTokens, completionTokens,
        ]
      );

      if (existing) {
        if (!existing.endpoint && entry.endpoint) {
          db.run(`UPDATE usageHistory SET endpoint = ? WHERE id = ?`, [entry.endpoint, existing.id]);
        }
        return;
      }

      const measurement = usageMeasurement(entry);
      const evidence = entry.tariffEvidence;
      const captured = !entry.settledPricing && entry.settledCost == null &&
        evidence?.provider === entry.provider && evidence?.model === entry.model ? evidence : null;
      const tariffBasis = captured ? REQUEST_TARIFF_BASIS : undefined;
      const basis = usagePricingBasis(entry, { ...(captured ?? entry), tariffBasis }, measurement.resolvedModel);
      const tariff = entry.settledPricing ? { pricing: entry.settledPricing }
        : captured ? (basis.valid ? captured.select?.(measurement.serviceTier) : null) ?? resolveUsageTariff()
        : getUsageTariffAt(db, entry.provider, basis.valid ? basis.model : null, {
          serviceTier: measurement.serviceTier, at: basis.at, routedModel: basis.routedModel,
        });
      const { cost, costStatus, pricing } = priceUsageEntry(entry, measurement, tariff, basis.valid ? basis.model : null);
      const dateKey = getLocalDateKey(entry.timestamp);
      entry.cost = cost;
      entry.meta = {
        ...entry.meta, ...measurement, pricingModel: basis.pricingModel, routedModel: basis.routedModel,
        pricingAt: basis.pricingAt, tariffBasis, tariffProofRevision: captured?.tariffProofRevision, costStatus, pricing,
        dailyPendingCostCounted: costStatus === "pending" ? true : undefined,
        // Preserve the daily keys even if a duplicate supplies an endpoint
        // later or reconciliation runs with a different local timezone.
        ...(costStatus === "pending" && { dailyDateKey: dateKey, dailyEndpoint: entry.endpoint || null }),
      };

      const measured = db.get(
        `INSERT INTO usageHistory(timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, cost, status, tokens, meta, requestId)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${measuredUsageColumns}, ${costCoverageColumns}`,
        [
          entry.timestamp, entry.provider || null, entry.model || null,
          entry.connectionId || null, entry.apiKey || null, entry.endpoint || null,
          promptTokens, completionTokens, entry.cost || 0, entry.status || "ok",
          stringifyJson(tokens), stringifyJson(entry.meta ?? {}), entry.requestId ?? null,
        ]
      );

      const row = db.get(`SELECT data FROM usageDaily WHERE dateKey = ?`, [dateKey]);
      const day = row ? parseJson(row.data, {}) : {};
      if (row) initializeDailyCostCoverage(day);
      aggregateEntryToDay(day, entry, measured);
      db.run(`INSERT INTO usageDaily(dateKey, data) VALUES(?, ?) ON CONFLICT(dateKey) DO UPDATE SET data = excluded.data`, [dateKey, stringifyJson(day)]);

      // Atomic counter increment in same transaction
      const cur = db.get(`SELECT value FROM _meta WHERE key = 'totalRequestsLifetime'`);
      const next = (cur ? parseInt(cur.value, 10) : 0) + 1;
      db.run(`INSERT INTO _meta(key, value) VALUES('totalRequestsLifetime', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, [String(next)]);
      recentEntry = recentRequest(entry, measured);
    });

    if (recentEntry) {
      pushToRing(recentEntry);
      scheduleStatsEvent("update", 250);
      if (entry.meta.costStatus === "pending") statsEmitter.emit("pricing:missing");
    }
  } catch (e) {
    console.error("Failed to save usage stats:", e);
  }
}

function loadKeyIdentities(db) {
  const identities = new Map();
  for (const row of db.all(`SELECT k.id, k.name, k.key_version, k.key_ciphertext, h.fingerprint FROM apiKeys k
      LEFT JOIN retiredKeyFingerprints h ON h.keyId=k.id`)) {
    const key = decryptKey(db, row);
    const info = { name: row.name, id: row.id, masked: maskApiKey(key) };
    if (key !== null) identities.set(fingerprint(key), info);
    if (row.fingerprint) identities.set(row.fingerprint, info);
  }
  return identities;
}

export async function getUsageHistory(filter = {}) {
  const db = await getAdapter();
  const conds = [];
  const params = [];

  if (filter.requestId) { conds.push("requestId = ?"); params.push(filter.requestId); }
  if (filter.provider) { conds.push("provider = ?"); params.push(filter.provider); }
  if (filter.model) { conds.push("model = ?"); params.push(filter.model); }
  if (filter.startDate) { conds.push("timestamp >= ?"); params.push(new Date(filter.startDate).toISOString()); }
  if (filter.endDate) { conds.push("timestamp <= ?"); params.push(new Date(filter.endDate).toISOString()); }

  const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
  const rows = db.all(`SELECT requestId, meta, timestamp, provider, model, connectionId, apiKey, endpoint, cost, status, tokens,
    ${measuredUsageColumns} FROM usageHistory ${where} ORDER BY id ASC`, params);

  const identities = loadKeyIdentities(db);
  return rows.map((r) => ({
    requestId: r.requestId, meta: publicPricingEvidence(parseJson(r.meta, {})),
    keyId: identities.get(storedIdentity(r.apiKey))?.id ?? null,
    timestamp: r.timestamp, provider: r.provider, model: r.model,
    connectionId: r.connectionId, apiKeyMasked: maskApiKey(r.apiKey), endpoint: r.endpoint,
    cost: r.cost, status: r.status, tokens: parseJson(r.tokens, {}),
    promptTokens: r.inputTokens, completionTokens: r.outputTokens, cachedTokens: r.cachedTokens,
  }));
}

function publicPricingEvidence(meta) {
  return meta && typeof meta === "object" ? publicModelFields(meta) : meta;
}

function loadDaysInRange(adapter, maxDays, now) {
  if (maxDays == null) {
    return adapter.all(`SELECT dateKey, data FROM usageDaily ORDER BY dateKey ASC`);
  }
  const { start, end } = localCalendarBounds(maxDays, now);
  return adapter.all(`SELECT dateKey, data FROM usageDaily WHERE dateKey >= ? AND dateKey < ? ORDER BY dateKey ASC`,
    [getLocalDateKey(start), getLocalDateKey(end)]);
}

function providerCounter(stats, provider) {
  const key = provider || "unknown";
  if (!Object.hasOwn(stats.byProvider, key)) {
    Object.defineProperty(stats.byProvider, key, { value: {}, enumerable: true });
  }
  return stats.byProvider[key];
}

export async function getUsageStats(period = "all") {
  const db = await getAdapter();

  const [{ getProviderConnections }, { getProviderNodes }] = await Promise.all([
    import("./connectionsRepo.js"),
    import("./nodesRepo.js"),
  ]);

  let allConnections = [];
  try { allConnections = await getProviderConnections(); } catch {}
  const connectionMap = {};
  for (const c of allConnections) connectionMap[c.id] = c.name || c.email || c.id;

  const providerNodeNameMap = {};
  try {
    const nodes = await getProviderNodes();
    for (const n of nodes) if (n.id && n.name) providerNodeNameMap[n.id] = n.name;
  } catch {}

  const apiKeyMap = loadKeyIdentities(db);

  const recentRequests = summarizeRecentRequests(loadRecentRequests(db, 100));
  const totals = {};

  const stats = {
    totalRequests: 0,
    totalPromptTokens: 0, totalCompletionTokens: 0, totalCachedTokens: 0, totalCost: 0,
    byProvider: {}, byModel: {}, byAccount: {}, byApiKey: {}, byEndpoint: {},
    last10Minutes: [],
    pending: pendingRequests,
    activeRequests: [],
    recentRequests,
    errorProvider: (Date.now() - lastErrorProvider.ts < 10000) ? lastErrorProvider.provider : "",
  };

  // Active requests
  for (const [connectionId, models] of Object.entries(pendingRequests.byAccount)) {
    for (const [modelKey, count] of Object.entries(models)) {
      if (count > 0) {
        const accountName = connectionMap[connectionId] || `Account ${connectionId.slice(0, 8)}...`;
        const match = modelKey.match(/^(.*) \((.*)\)$/);
        stats.activeRequests.push({
          model: match ? match[1] : modelKey,
          provider: match ? match[2] : "unknown",
          account: accountName, count,
        });
      }
    }
  }

  // last10Minutes — query 10min window
  const now = new Date();
  const currentMinuteStart = new Date(Math.floor(now.getTime() / 60000) * 60000);
  const tenMinutesAgo = new Date(currentMinuteStart.getTime() - 9 * 60 * 1000);
  const bucketMap = {};
  for (let i = 0; i < 10; i++) {
    const ts = currentMinuteStart.getTime() - (9 - i) * 60 * 1000;
    bucketMap[ts] = {
      requests: 0, promptTokens: 0, completionTokens: 0, cost: 0,
      partialUsage: 0, inputUnreported: 0, outputUnreported: 0, usageUnreported: 0,
      unknownCosts: 0, pendingCosts: 0,
    };
    stats.last10Minutes.push(bucketMap[ts]);
  }
  const recent10 = db.all(
    `SELECT timestamp, cost, ${measuredUsageWithCostCoverage}
     FROM usageHistory WHERE timestamp >= ? AND timestamp <= ?`,
    [tenMinutesAgo.toISOString(), now.toISOString()]
  );
  for (const r of recent10) {
    const tt = new Date(r.timestamp).getTime();
    const minuteStart = Math.floor(tt / 60000) * 60000;
    const bucket = bucketMap[minuteStart];
    if (bucket) {
      bucket.requests++;
      bucket.promptTokens += r.inputTokens ?? 0;
      bucket.completionTokens += r.outputTokens ?? 0;
      bucket.cost += r.cost ?? 0;
      addUsageCoverage(bucket, measuredUsageValues(r, r.usageKind));
    }
  }

  if (!LIVE_PERIODS.has(period)) {
    const maxDays = usageCalendarDays(period);
    const dayRows = loadDaysInRange(db, maxDays, +now);

    for (const dr of dayRows) {
      const dateKey = dr.dateKey;
      const day = parseJson(dr.data, {});
      mergeDailyUsageCounters(totals, day);

      for (const [prov, p] of Object.entries(day.byProvider || {})) {
        mergeDailyUsageCounters(providerCounter(stats, prov), p);
      }

      for (const [mk, m] of Object.entries(day.byModel || {})) {
        const rawModel = m.rawModel || mk.split("|")[0];
        const provider = (Object.hasOwn(m, "provider") ? m.provider : mk.split("|")[1]) || "";
        // Provider-less usage is already in daily totals and the model bucket.
        if (!provider) mergeDailyUsageCounters(providerCounter(stats), m);
        const statsKey = provider ? `${rawModel} (${provider})` : rawModel;
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byModel[statsKey]) {
          stats.byModel[statsKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        mergeDailyUsageCounters(stats.byModel[statsKey], m);
        if (dateKey > (stats.byModel[statsKey].lastUsed || "")) stats.byModel[statsKey].lastUsed = dateKey;
      }

      for (const [connId, a] of Object.entries(day.byAccount || {})) {
        const accountName = connectionMap[connId] || `Account ${connId.slice(0, 8)}...`;
        const rawModel = a.rawModel || "";
        const provider = a.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const accountKey = `${rawModel} (${provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, connectionId: connId, accountName, lastUsed: dateKey };
        }
        mergeDailyUsageCounters(stats.byAccount[accountKey], a);
        if (dateKey > (stats.byAccount[accountKey].lastUsed || "")) stats.byAccount[accountKey].lastUsed = dateKey;
      }

      for (const ak of Object.values(day.byApiKey || {})) {
        const rawModel = ak.rawModel || "";
        const provider = ak.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        const apiKeyVal = ak.apiKey ? ak.apiKey.trim() : null;
        const keyInfo = apiKeyVal ? apiKeyMap.get(storedIdentity(apiKeyVal)) : null;
        const apiKeyMasked = keyInfo?.masked || maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || (apiKeyVal ? (apiKeyMasked || apiKeyVal.slice(0, 8) + "...") : "Local (No API Key)");
        const apiKeyKey = keyInfo?.id ?? storedIdentity(apiKeyVal);
        const akKey = `${apiKeyKey}|${rawModel}|${provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, keyId: keyInfo?.id ?? null, lastUsed: dateKey };
        }
        mergeDailyUsageCounters(stats.byApiKey[akKey], ak);
        if (dateKey > (stats.byApiKey[akKey].lastUsed || "")) stats.byApiKey[akKey].lastUsed = dateKey;
      }

      for (const [epKey, ep] of Object.entries(day.byEndpoint || {})) {
        const endpoint = ep.endpoint || epKey.split("|")[0] || "Unknown";
        const rawModel = ep.rawModel || "";
        const provider = ep.provider || "";
        const providerDisplayName = providerNodeNameMap[provider] || provider;
        if (!stats.byEndpoint[epKey]) {
          stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel, provider: providerDisplayName, lastUsed: dateKey };
        }
        mergeDailyUsageCounters(stats.byEndpoint[epKey], ep);
        if (dateKey > (stats.byEndpoint[epKey].lastUsed || "")) stats.byEndpoint[epKey].lastUsed = dateKey;
      }
    }

    // Overlay precise lastUsed timestamps from history.
    // ponytail: overlay scans only a recent window; entries older than that keep
    // day-level lastUsed from usageDaily. Upgrade to a materialized per-key
    // MAX(timestamp) table if exact old timestamps ever matter.
    const OVERLAY_WINDOW_MS = 2 * 86400000;
    const overlayCutoff = +now - OVERLAY_WINDOW_MS;
    const histRows = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint FROM usageHistory WHERE timestamp >= ?`,
      [new Date(overlayCutoff).toISOString()]
    );
    for (const e of histRows) {
      const ts = e.timestamp;
      const modelKey = e.provider ? `${e.model} (${e.provider})` : e.model;
      if (stats.byModel[modelKey] && new Date(ts) > new Date(stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = ts;

      if (e.connectionId) {
        const accountName = connectionMap[e.connectionId] || `Account ${e.connectionId.slice(0, 8)}...`;
        const accountKey = `${e.model} (${e.provider} - ${accountName})`;
        if (stats.byAccount[accountKey] && new Date(ts) > new Date(stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = ts;
      }

      const apiKeyKey = (e.apiKey && typeof e.apiKey === "string")
        ? `${apiKeyMap.get(storedIdentity(e.apiKey))?.id ?? storedIdentity(e.apiKey)}|${e.model}|${e.provider || "unknown"}`
        : "local-no-key";
      if (stats.byApiKey[apiKeyKey] && new Date(ts) > new Date(stats.byApiKey[apiKeyKey].lastUsed)) stats.byApiKey[apiKeyKey].lastUsed = ts;

      const endpoint = e.endpoint || "Unknown";
      const endpointKey = `${endpoint}|${e.model}|${e.provider || "unknown"}`;
      if (stats.byEndpoint[endpointKey] && new Date(ts) > new Date(stats.byEndpoint[endpointKey].lastUsed)) stats.byEndpoint[endpointKey].lastUsed = ts;
    }
  } else {
    const { where, params } = rangeFilter(parseUsageRange(new URLSearchParams({ period }), +now));
    const filtered = db.all(
      `SELECT timestamp, provider, model, connectionId, apiKey, endpoint, cost,
        ${measuredUsageWithCostCoverage} FROM usageHistory WHERE ${where}`,
      params
    );

    for (const r of filtered) {
      const values = { ...measuredUsageValues(r, r.usageKind), requests: 1, cost: r.cost ?? 0 };
      const providerDisplayName = providerNodeNameMap[r.provider] || r.provider;
      mergeUsageCounters(totals, values);

      mergeUsageCounters(providerCounter(stats, r.provider), values);

      const modelKey = r.provider ? `${r.model} (${r.provider})` : r.model;
      if (!stats.byModel[modelKey]) {
        stats.byModel[modelKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      mergeUsageCounters(stats.byModel[modelKey], values);
      if (new Date(r.timestamp) > new Date(stats.byModel[modelKey].lastUsed)) stats.byModel[modelKey].lastUsed = r.timestamp;

      if (r.connectionId) {
        const accountName = connectionMap[r.connectionId] || `Account ${r.connectionId.slice(0, 8)}...`;
        const accountKey = `${r.model} (${r.provider} - ${accountName})`;
        if (!stats.byAccount[accountKey]) {
          stats.byAccount[accountKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, connectionId: r.connectionId, accountName, lastUsed: r.timestamp };
        }
        mergeUsageCounters(stats.byAccount[accountKey], values);
        if (new Date(r.timestamp) > new Date(stats.byAccount[accountKey].lastUsed)) stats.byAccount[accountKey].lastUsed = r.timestamp;
      }

      if (r.apiKey && typeof r.apiKey === "string") {
        const apiKeyVal = r.apiKey.trim();
        const keyInfo = apiKeyMap.get(storedIdentity(apiKeyVal));
        const apiKeyMasked = keyInfo?.masked || maskApiKey(apiKeyVal);
        const keyName = keyInfo?.name || apiKeyMasked || r.apiKey.slice(0, 8) + "...";
        const apiKeyKey = keyInfo?.id ?? storedIdentity(apiKeyVal);
        const akKey = `${apiKeyKey}|${r.model}|${r.provider || "unknown"}`;
        if (!stats.byApiKey[akKey]) {
          stats.byApiKey[akKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked, keyName, apiKeyKey, keyId: keyInfo?.id ?? null, lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey[akKey];
        mergeUsageCounters(ake, values);
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      } else {
        if (!stats.byApiKey["local-no-key"]) {
          stats.byApiKey["local-no-key"] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, rawModel: r.model, provider: providerDisplayName, apiKeyMasked: null, keyName: "Local (No API Key)", apiKeyKey: "local-no-key", lastUsed: r.timestamp };
        }
        const ake = stats.byApiKey["local-no-key"];
        mergeUsageCounters(ake, values);
        if (new Date(r.timestamp) > new Date(ake.lastUsed)) ake.lastUsed = r.timestamp;
      }

      const endpoint = r.endpoint || "Unknown";
      const epKey = `${endpoint}|${r.model}|${r.provider || "unknown"}`;
      if (!stats.byEndpoint[epKey]) {
        stats.byEndpoint[epKey] = { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, cost: 0, endpoint, rawModel: r.model, provider: providerDisplayName, lastUsed: r.timestamp };
      }
      const epe = stats.byEndpoint[epKey];
      mergeUsageCounters(epe, values);
      if (new Date(r.timestamp) > new Date(epe.lastUsed)) epe.lastUsed = r.timestamp;
    }
  }

  stats.totalPromptTokens = totals.promptTokens ?? 0;
  stats.totalCompletionTokens = totals.completionTokens ?? 0;
  stats.totalCachedTokens = totals.cachedTokens ?? 0;
  stats.totalCost = totals.cost ?? 0;
  addUsageCoverage(stats, totals);
  stats.totalRequests = totals.requests ?? 0;
  return stats;
}

function chartBucket(label, summary) {
  const day = summary ?? {};
  if (summary) initializeDailyCostCoverage(day);
  const input = day.promptTokens ?? 0;
  const output = day.completionTokens ?? 0;
  const bucket = { label, tokens: input + output, input, output, cost: day.cost ?? 0, requests: day.requests ?? 0 };
  addUsageCoverage(bucket, day);
  return bucket;
}

function addChartUsage(bucket, row) {
  const input = row.inputTokens ?? 0;
  const output = row.outputTokens ?? 0;
  bucket.tokens += input + output;
  bucket.input += input;
  bucket.output += output;
  bucket.cost += row.cost ?? 0;
  bucket.requests++;
  addUsageCoverage(bucket, measuredUsageValues(row, row.usageKind));
}

export async function getChartData(period = "7d") {
  const db = await getAdapter();
  const now = Date.now();

  if (LIVE_PERIODS.has(period)) {
    const range = parseUsageRange(new URLSearchParams({ period }), now);
    const { where, params } = rangeFilter(range);
    const startTime = Date.parse(range.from);
    const bucketMs = range.bucketSeconds * 1000;
    const endTime = range.includesNow ? now : Date.parse(range.to);
    const bucketCount = Math.ceil((endTime - startTime) / bucketMs);
    const labelFn = ts => new Date(ts).toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false });
    const buckets = Array.from({ length: bucketCount }, (_, i) => chartBucket(labelFn(startTime + i * bucketMs)));

    const rows = db.all(
      `SELECT timestamp, cost, ${measuredUsageWithCostCoverage} FROM usageHistory WHERE ${where}`,
      params
    );
    for (const row of rows) {
      const idx = Math.min(bucketCount - 1, Math.floor((Date.parse(row.timestamp) - startTime) / bucketMs));
      if (buckets[idx]) addChartUsage(buckets[idx], row);
    }
    return buckets;
  }

  const labelFn = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

  if (period === "all") {
    const dayRows = loadDaysInRange(db, null);
    if (!dayRows.length) return [];
    const dayMap = new Map(dayRows.map(row => [row.dateKey, parseJson(row.data, {})]));

    const earliest = new Date(dayRows[0].dateKey + "T00:00:00");
    const { start: today } = localCalendarBounds(1, now);
    const latest = new Date(dayRows.at(-1).dateKey + "T00:00:00");
    const last = Math.max(+today, +latest);

    const buckets = [];
    const d = new Date(earliest);
    while (+d <= last) {
      buckets.push(chartBucket(labelFn(d), dayMap.get(getLocalDateKey(d))));
      d.setDate(d.getDate() + 1);
      d.setHours(0, 0, 0, 0);
    }
    return buckets;
  }

  const bucketCount = usageCalendarDays(period) ?? 60;
  const { start } = localCalendarBounds(bucketCount, now);
  const dayRows = loadDaysInRange(db, bucketCount, now);
  const dayMap = new Map(dayRows.map(row => [row.dateKey, parseJson(row.data, {})]));

  return Array.from({ length: bucketCount }, (_, i) => {
    const d = new Date(start);
    d.setDate(d.getDate() + i);
    return chartBucket(labelFn(d), dayMap.get(getLocalDateKey(d)));
  });
}

function formatLogDate(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(date.getDate())}-${pad(date.getMonth() + 1)}-${date.getFullYear()} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

// No-op: request log is now derived from usageHistory table on read.
export async function appendRequestLog() {}

export async function getRecentLogs(limit = 200) {
  try {
    const db = await getAdapter();
    const rows = db.all(
      `SELECT requestId, timestamp, provider, model, connectionId, status, ${measuredUsageColumns}
       FROM usageHistory ORDER BY id DESC LIMIT ?`,
      [limit],
    );
    if (!rows.length) return [];

    const connMap = {};
    try {
      const { getProviderConnections } = await import("./connectionsRepo.js");
      const connections = await getProviderConnections();
      for (const c of connections) connMap[c.id] = c.name || c.email || "";
    } catch {}

    return rows.map((r) => {
      const ts = formatLogDate(new Date(r.timestamp));
      const p = r.provider?.toUpperCase() || "-";
      const m = r.model || "-";
      const account = connMap[r.connectionId] || (r.connectionId ? r.connectionId.slice(0, 8) : "-");
      const sent = r.inputTokens ?? "-";
      const received = r.outputTokens ?? "-";
      return `${ts} | ${m} | ${p} | ${account} | ${sent} | ${received} | ${r.status || "-"}${r.requestId ? ` | ${r.requestId}` : ""}`;
    });
  } catch (e) {
    console.error("[usageRepo] getRecentLogs failed:", e.message);
    return [];
  }
}
