import { setImmediate } from "node:timers/promises";
import { getAdapter } from "../driver.js";
import { parseJson, stringifyJson } from "../helpers/jsonCol.js";
import { getLocalDateKey, settleDailyUsageCost } from "../helpers/usageDaily.js";
import { getUsageTariffAt } from "./pricingRepo.js";
import { measuredComponents, priceMeasuredUsage, priceUsageEntry, REQUEST_TARIFF_BASIS, usagePricingBasis } from "./usagePricing.js";

import { publicModel, publicText } from "../../usage/reportFields.js";

const CURSOR_KEY = "pendingUsageReconcileCursor";
const BATCH_SIZE = 100;
const MAX_BATCH_SIZE = 250;
const pendingFilter = `cost = 0 AND CASE WHEN json_valid(meta) THEN
  json_extract(meta, '$.costStatus') = 'pending' AND json_extract(meta, '$.usageKind') = 'reported'
  AND json_type(meta, '$.usageReported') = 'true' AND coalesce(json_extract(meta, '$.pricing.source'), '') <> 'user'
  AND coalesce(json_extract(meta, '$.pricing.kind'), '') <> 'custom'
  AND json_extract(meta, '$.pricing.repricedAt') IS NULL
  AND coalesce(json_extract(meta, '$.pricing.settled'), 0) = 0 END`;
const modelExpr = `CASE WHEN json_valid(meta) THEN
  CASE WHEN json_type(meta, '$.pricingModel') IS NOT NULL THEN json_extract(meta, '$.pricingModel')
    ELSE coalesce(json_extract(meta, '$.resolvedModel'), model) END ELSE model END`;
const timeExpr = "coalesce(CASE WHEN json_valid(meta) THEN json_extract(meta, '$.pricingAt') END, timestamp)";
const tierExpr = "CASE WHEN json_valid(meta) THEN json_extract(meta, '$.serviceTier') END";

function boundedInteger(value, max, label, min = 1) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new TypeError(`Invalid ${label}`);
  return value;
}

function dailyEntry(row, meta) {
  return { ...row, endpoint: Object.hasOwn(meta, "dailyEndpoint") ? meta.dailyEndpoint : row.endpoint };
}

function reconcileBatch(db, batchSize) {
  return db.transaction(() => {
    // Claim the writer lock before reading the cursor, tariffs or aggregates.
    db.run("INSERT INTO _meta(key, value) VALUES (?, '{}') ON CONFLICT(key) DO NOTHING", [CURSOR_KEY]);
    const cursor = parseJson(db.get("SELECT value FROM _meta WHERE key = ?", [CURSOR_KEY]).value, {});
    const after = cursor?.after ?? 0;
    const through = cursor?.through ?? db.get("SELECT coalesce(max(id), 0) AS id FROM usageHistory").id;
    const rows = db.all(`SELECT id, timestamp, provider, model, connectionId, apiKey, endpoint, promptTokens, completionTokens, tokens, meta,
      (${pendingFilter}) AS pending FROM usageHistory WHERE id > ? AND id <= ? ORDER BY id LIMIT ?`,
    [after, through, batchSize]);
    let pending = 0;
    let reconciled = 0;
    let skippedDaily = 0;
    let costDelta = 0;
    const days = new Map();
    for (const row of rows) {
      if (!row.pending) continue;
      const tokens = parseJson(row.tokens, null);
      if (!measuredComponents(tokens) || tokens.prompt_tokens !== row.promptTokens ||
          tokens.completion_tokens !== row.completionTokens) continue;
      const meta = parseJson(row.meta, {});
      pending++;
      const basis = usagePricingBasis(row, meta, meta.resolvedModel);
      if (!basis.valid) continue;
      const tariff = getUsageTariffAt(db, row.provider, basis.model, {
        at: basis.at, routedModel: basis.routedModel, serviceTier: meta.serviceTier, historicalOnly: true, customTime: "pending",
        excludeCustom: meta.tariffBasis === REQUEST_TARIFF_BASIS,
        explicitSourceOnly: meta.tariffBasis === REQUEST_TARIFF_BASIS,
        tariffProofRevision: meta.tariffProofRevision,
      });
      if (!tariff.rates) continue;
      const { cost, costStatus, pricing } = priceUsageEntry({ ...row, tokens }, meta, tariff, basis.model);
      if (costStatus !== "priced" && costStatus !== "free" && costStatus !== "zero") continue;

      const countedPending = meta.dailyPendingCostCounted === true;
      if (cost > 0 || countedPending) {
        const dateKey = meta.dailyDateKey ?? getLocalDateKey(row.timestamp);
        const entry = dailyEntry(row, meta);
        const day = days.get(dateKey) ?? parseJson(db.get("SELECT data FROM usageDaily WHERE dateKey = ?", [dateKey])?.data, null);
        if (settleDailyUsageCost(day, entry, cost, countedPending)) {
          skippedDaily++;
          continue;
        }
        days.set(dateKey, day);
      }

      const update = db.run("UPDATE usageHistory SET cost = ?, meta = ? WHERE id = ?", [cost, stringifyJson({
        ...meta, costStatus, pricing, ...(countedPending && { dailyPendingCostCounted: false }),
      }), row.id]);
      if (update.changes !== 1) throw new Error("Could not update pending usage history");
      reconciled++;
      costDelta += cost;
    }
    for (const [dateKey, day] of days) {
      const update = db.run("UPDATE usageDaily SET data = ? WHERE dateKey = ?", [stringifyJson(day), dateKey]);
      if (update.changes !== 1) throw new Error("Could not update pending usage daily totals");
    }

    const last = rows.at(-1)?.id ?? after;
    const done = last >= through || rows.length < batchSize;
    db.run("UPDATE _meta SET value = ? WHERE key = ?", [stringifyJson(done ? {} : { after: last, through }), CURSOR_KEY]);
    return { scanned: rows.length, pending, reconciled, skippedDaily, costDelta, done };
  });
}

let reconcileQueue = Promise.resolve();

export async function reconcilePendingUsage({ batchSize = BATCH_SIZE, maxBatches = Number.MAX_SAFE_INTEGER } = {}) {
  boundedInteger(batchSize, MAX_BATCH_SIZE, "batch size");
  boundedInteger(maxBatches, Number.MAX_SAFE_INTEGER, "batch count");
  const run = reconcileQueue.then(async () => {
    const db = await getAdapter();
    const progress = { batches: 0, scanned: 0, pending: 0, reconciled: 0, skippedDaily: 0, costDelta: 0, done: false };
    while (!progress.done && progress.batches < maxBatches) {
      const batch = reconcileBatch(db, batchSize);
      progress.batches++;
      for (const field of ["scanned", "pending", "reconciled", "skippedDaily", "costDelta"]) progress[field] += batch[field];
      progress.done = batch.done;
      if (!progress.done && progress.batches < maxBatches) await setImmediate();
    }
    return progress;
  });
  // A failed batch rolls back its own cursor. A new caller can retry it.
  reconcileQueue = run.catch(() => {});
  return run;
}

export async function getPendingUsageModels({ limit = BATCH_SIZE, offset = 0 } = {}) {
  boundedInteger(limit, MAX_BATCH_SIZE, "pending model limit");
  boundedInteger(offset, Number.MAX_SAFE_INTEGER, "pending model offset", 0);
  const db = await getAdapter();
  return db.transaction(() => {
    const grouped = `SELECT provider, ${modelExpr} AS model, ${tierExpr} AS serviceTier,
      count(*) AS pendingRequests, min(${timeExpr}) AS firstUsageAt, max(${timeExpr}) AS lastUsageAt
      FROM usageHistory WHERE ${pendingFilter} GROUP BY provider, ${modelExpr}, ${tierExpr}`;
    const summary = db.get(`SELECT count(*) AS totalModels, coalesce(sum(groups), 0) AS totalGroups,
      coalesce(sum(requests), 0) AS totalRequests FROM (
        SELECT count(*) AS groups, sum(pendingRequests) AS requests FROM (${grouped}) GROUP BY provider, model
      )`);
    const models = db.all(`${grouped} ORDER BY pendingRequests DESC, provider, model, serviceTier LIMIT ? OFFSET ?`, [limit, offset]);
    return { ...summary, models: models.map(row => ({
      ...row, provider: publicText(row.provider), model: publicModel(row.model),
      serviceTier: publicText(row.serviceTier), firstUsageAt: publicText(row.firstUsageAt),
      lastUsageAt: publicText(row.lastUsageAt),
    })) };
  });
}

/** Estimate a bounded page at today's tariff without changing stored totals. */
export async function getPendingUsageEstimate(provider, model, { serviceTier = null, limit = BATCH_SIZE, offset = 0 } = {}) {
  boundedInteger(limit, MAX_BATCH_SIZE, "pending estimate limit");
  boundedInteger(offset, Number.MAX_SAFE_INTEGER, "pending estimate offset", 0);
  const db = await getAdapter();
  const estimatedAt = new Date().toISOString();
  return db.transaction(() => {
    const rows = db.all(`SELECT timestamp, model, tokens, meta FROM usageHistory WHERE provider = ? AND ${pendingFilter}
      AND ${modelExpr} = ? AND ${tierExpr} IS ? ORDER BY id LIMIT ? OFFSET ?`,
    [provider, model, serviceTier, limit + 1, offset]);
    let estimatedRequests = 0;
    let estimatedCost = 0;
    const page = rows.slice(0, limit);
    const tariffs = new Map();
    for (const row of page) {
      const meta = parseJson(row.meta, {});
      const basis = usagePricingBasis(row, meta, meta.resolvedModel);
      if (!basis.valid) continue;
      if (!tariffs.has(basis.routedModel)) {
        tariffs.set(basis.routedModel, getUsageTariffAt(db, provider, basis.model, {
          at: estimatedAt, routedModel: basis.routedModel, serviceTier, customTime: "current",
        }));
      }
      const tariff = tariffs.get(basis.routedModel);
      const { cost, costStatus } = priceMeasuredUsage(parseJson(row.tokens, null), tariff, serviceTier);
      if (costStatus === "priced" || costStatus === "free" || costStatus === "zero") {
        estimatedRequests++;
        estimatedCost += cost;
      }
    }
    return { estimatedAt, estimatedCost, estimatedRequests, scannedRequests: page.length, hasMore: rows.length > limit };
  });
}
