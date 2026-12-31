import { getAdapter } from "../driver.js";
import { connectionName, publicModel } from "../../usage/reportFields.js";
import { category, costStatus, failed, keyDirectory, latency, measuredUsageColumns, missingTariff,
  numeric, pendingCost, providerLabels, reportFilter, unknownCost, usageKind } from "./usageReportSql.js";

const split = "cachedTokens + coalesce(cacheWrittenTokens,0) <= inputTokens";
const unsampled = "coalesce(inputTokens,outputTokens,cachedTokens,cacheWrittenTokens,cacheWritten1h,reasoningTokens) IS NULL";
const coverage = `count(CASE WHEN ${unsampled} THEN 1 END) AS usageUnreported,
  count(CASE WHEN ${usageKind}='partial' AND NOT (${unsampled}) THEN 1 END) AS partialUsage,
  count(*) - count(inputTokens) AS inputUnreported, count(*) - count(outputTokens) AS outputUnreported,
  count(CASE WHEN ${unknownCost} THEN 1 END) AS unknownCosts`;
const counter = path => `CASE WHEN json_type(meta,'$.${path}')='integer' THEN ${numeric("meta",path)} END`;
const tokenTotals = `sum(inputTokens) AS inputTokens, sum(outputTokens) AS outputTokens,
  sum(coalesce(inputTokens + outputTokens,inputTokens,outputTokens)) AS tokens`;
const tokenDetails = "sum(cachedTokens) AS cachedTokens, sum(reasoningTokens) AS reasoningTokens";
const observations = `${coverage},
  count(CASE WHEN ${missingTariff} THEN 1 END) AS missingTariffs,
  sum(${counter("attempts")}) AS attempts, count(${counter("attempts")}) AS attemptSamples,
  sum(${counter("fallbacks")}) AS fallbacks, count(${counter("fallbacks")}) AS fallbackSamples,
  sum(inputTokens) AS measuredInput,
  sum(CASE WHEN ${split} THEN inputTokens END) AS splitInput,
  sum(CASE WHEN ${split} THEN cachedTokens END) AS splitCached,
  sum(CASE WHEN ${split} THEN coalesce(cacheWrittenTokens,0) END) AS splitWritten,
  sum(cacheWritten1h) AS cacheWritten1h,
  count(CASE WHEN ${pendingCost} THEN 1 END) AS pendingCosts`;

// Only compare cache reads with input from the same measured requests.
function withSplit(row) {
  const { splitInput, splitCached } = row;
  return {
    ...row,
    newInput: splitInput == null ? null : splitInput - splitCached - row.splitWritten,
    cacheShare: splitInput > 0 ? 100 * splitCached / splitInput : null,
  };
}

const measures = `count(*) AS requests, ${tokenTotals}, coalesce(sum(cost),0) AS cost, avg(${failed}) AS errorRate`;
const ranked = " ORDER BY requests DESC, 1 LIMIT 20";

function usageAnalytics(db, range) {
  function readReport() {
    const keys = keyDirectory(db);
    const providerName = providerLabels(db);
    const { where, params } = reportFilter(range, keys);
    const history = " FROM usageHistory WHERE " + where;
    const measuredHistory = `FROM (SELECT timestamp,provider,model,connectionId,apiKey,status,cost,meta,
      ${measuredUsageColumns} ${history})`;
    const all = sql => db.all(sql, params);
    const one = sql => db.get(sql, params);
    const summary = one(`SELECT count(*) AS requests, count(*) - total(${failed}) AS success,
      coalesce(sum(${failed}),0) AS failed, sum(inputTokens) AS inputTokens, sum(outputTokens) AS outputTokens,
      ${tokenDetails}, coalesce(sum(cost),0) AS estimatedCost, ${observations} ${measuredHistory}`);
    const { requests, success, failed: failures, inputTokens, outputTokens, cachedTokens,
      reasoningTokens, estimatedCost, ...samples } = summary;
    const totals = { requests, success, failed: failures, inputTokens, outputTokens, cachedTokens,
      reasoningTokens, estimatedCost, usageUnreported: samples.usageUnreported };
    const measurements = withSplit(samples);
    // Nearest rank: ceil(percent * measured / 100); unmeasured rows never enter the window.
    const latencyMs = one(`WITH samples AS (SELECT ${latency} AS ms ${history}), ordered AS (
      SELECT ms, row_number() OVER (ORDER BY ms) AS n, count(*) OVER () AS measured FROM samples WHERE ms IS NOT NULL)
      SELECT avg(ms) AS avg, ${[50,95,99].map(p => `max(CASE WHEN n=(${p}*measured+99)/100 THEN ms END) AS p${p}`).join(",")} FROM ordered`);

    const breakdowns = {};
    for (const field of ["provider", "model"]) {
      breakdowns[field] = all(`SELECT ${field} AS name, ${measures}, ${field === "model" ? `${tokenDetails}, ${observations}` : coverage}
        ${measuredHistory} GROUP BY ${field}` + ranked)
        .map(row => ({ ...(field === "model" ? withSplit(row) : row), name: field === "provider" ? providerName(row.name) : publicModel(row.name) }));
    }
    const connectionGroups = " GROUP BY provider,connectionId";
    const labelConnection = ({ provider, connectionId, ...rest }) => ({ name: connectionName(providerName(provider), connectionId), ...rest });
    breakdowns.connection = all(`SELECT provider, connectionId, ${measures}, ${coverage} ${measuredHistory} ${connectionGroups}
      ORDER BY requests DESC,provider,connectionId LIMIT 20`).map(labelConnection);

    // Aggregate in SQLite before joining the small directory; rotated keys count as one identity.
    const directory = [...keys].map(([ref, key]) => [ref, key.id, key.name, key.project]);
    breakdowns.apiKey = db.all(`WITH directory AS MATERIALIZED (SELECT json_extract(value,'$[0]') ref,
      json_extract(value,'$[1]') id,json_extract(value,'$[2]') name,json_extract(value,'$[3]') project FROM json_each(?)),
      groups AS (SELECT apiKey, count(*) n, ${tokenTotals}, sum(cost) c, sum(${failed}) f, ${coverage} ${measuredHistory} GROUP BY apiKey)
      SELECT d.id,d.name,d.project,sum(usageUnreported) usageUnreported,sum(partialUsage) partialUsage,
      sum(inputUnreported) inputUnreported,sum(outputUnreported) outputUnreported,sum(unknownCosts) unknownCosts,
      sum(n) requests,sum(tokens) tokens,sum(inputTokens) inputTokens,sum(outputTokens) outputTokens,
      coalesce(sum(c),0) cost,1.0*sum(f)/sum(n) errorRate
      FROM groups g LEFT JOIN directory d ON d.ref=g.apiKey GROUP BY d.id,d.name,d.project` + ranked, [JSON.stringify(directory), ...params]);

    const bucket = range.bucketSeconds;
    const offset = range.localBuckets === "hour" ? Date.parse(range.from) / 1000 : 0;
    const dayBucket = range.localBuckets === "day";
    // At an aligned live endpoint, put that final millisecond in the last existing bucket.
    const epoch = range.includesNow ? "min(unixepoch(timestamp), ?)" : "unixepoch(timestamp)";
    const epochParams = range.includesNow ? [Math.floor((Date.parse(range.to) - 2) / 1000)] : [];
    const bucketSql = dayBucket ? "date(timestamp, 'localtime')" :
      `strftime('%Y-%m-%dT%H:%M:%SZ', ${epoch} - (((${epoch} - ?) % ? + ?) % ?), 'unixepoch')`;
    const timeSeries = db.all(`SELECT ${bucketSql} AS timestamp,
      count(*) AS requests, sum(${failed}) AS failed, ${tokenTotals}, coalesce(sum(cost),0) AS cost, ${coverage}
      ${measuredHistory} GROUP BY 1 ORDER BY 1`, dayBucket ? params : [...epochParams, ...epochParams, offset, bucket, bucket, bucket, ...params]);
    if (dayBucket) {
      for (const row of timeSeries) {
        if (row.timestamp) row.timestamp = new Date(`${row.timestamp}T00:00:00`).toISOString();
      }
    }
    const heatmap = all(`SELECT CAST(strftime('%w',timestamp) AS INTEGER) AS day,
      CAST(strftime('%H',timestamp) AS INTEGER) AS hour,count(*) AS requests ${history} GROUP BY 1,2 ORDER BY 1,2`);

    const errors = all(`WITH counts AS MATERIALIZED (SELECT provider,connectionId,coalesce(${category},'unknown') category,
      count(*) n ${history} AND connectionId IS NOT NULL AND ${failed}=1 GROUP BY provider,connectionId,3),
      top AS (SELECT provider,connectionId,sum(n) failed FROM counts ${connectionGroups} ORDER BY failed DESC,provider,connectionId LIMIT 20)
      SELECT top.*,json_group_object(counts.category,n) categories FROM top JOIN counts ON counts.provider IS top.provider
      AND counts.connectionId=top.connectionId GROUP BY top.provider,top.connectionId ORDER BY failed DESC,top.provider,top.connectionId`)
      .map(({ categories, ...row }) => ({ ...labelConnection(row), categories: JSON.parse(categories) }));

    const tariffs = all(`SELECT DISTINCT json_extract(meta,'$.pricing.source') source,
      json_extract(meta,'$.pricing.version') version, json_extract(meta,'$.pricing.updatedAt') updatedAt
      ${history} AND json_extract(meta,'$.pricing.source') IN ('user','models.dev','litellm','snapshot','default') AND json_extract(meta,'$.pricing.matched') IS NOT 0 ORDER BY 1,2,3`)
      .filter(r => [r.version, r.updatedAt].every(v => v == null || v === "legacy" || (v === r.version && /^\d{1,19}$/.test(v)) || /^\d{4}-\d\d-\d\d(?:T[\d:.]+Z)?$/.test(v)));
    return { range, totals, measurements, latencyMs, costsEstimated: true, tariffs, breakdowns, timeSeries, heatmap, errorConnections: errors };
  }
  // sql.js has one synchronous connection; its transaction wrapper schedules a full DB export even for reads.
  return db.driver === "sql.js" ? readReport() : db.transaction(readReport);
}

function openExport(db, range, limit) {
  const keys = keyDirectory(db);
  const providerName = providerLabels(db);
  const { where, params } = reportFilter(range, keys);
  // Count and capture append boundary in the same read. No long-lived SQLite transaction on slow downloads.
  const { n, first, last } = db.get(`SELECT count(*) n,min(id) first,max(id) last FROM
    (SELECT id FROM usageHistory WHERE ${where} LIMIT ?)`, [...params, limit + 1]);
  const page = (after, pageSize) => db.all(`SELECT id,timestamp,requestId,provider,model,apiKey,connectionId,endpoint,status,
        ${measuredUsageColumns},
        CASE WHEN ${costStatus} IN ('pending','unknown','partial','missing','estimated') THEN NULL ELSE cost END cost,
        CASE WHEN ${costStatus} IN ('pending','unknown','partial','missing','estimated','zero','free','priced') THEN ${costStatus} END costStatus,
        json_extract(meta,'$.resolvedModel') resolvedModel,json_extract(meta,'$.serviceTier') serviceTier,
        CASE WHEN ${usageKind} IN ('reported','partial','estimated','missing','unknown') THEN ${usageKind} END usageKind,
        ${latency} latencyMs,
        ${numeric("meta","attempts")} attempts,${numeric("meta","fallbacks")} fallbacks,${category} errorCategory
        FROM usageHistory NOT INDEXED WHERE id>? AND id<=? AND ${where} ORDER BY id LIMIT ?`, [after,last,...params,pageSize]);
  return { keys, providerName, n, first, last, page };
}

// Bind one connection for the report, including later pulls of an export stream.
export function createUsageReports(db) {
  return {
    analytics: range => usageAnalytics(db, range),
    openExport: (range, limit) => openExport(db, range, limit),
  };
}

export async function getUsageReports() {
  return createUsageReports(await getAdapter());
}
