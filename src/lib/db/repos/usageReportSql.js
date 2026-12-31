import { decryptKey } from "../helpers/keyEncryption.js";
import { fingerprint } from "../helpers/usageFingerprint.js";
import { ERROR_CATEGORY } from "open-sse/config/inferenceErrors.js";

import { publicText, publicKeyOwnership } from "../../../shared/utils/keyOwnership.js";

export function providerLabels(db) {
  const names = new Map(db.all("SELECT id,name FROM providerNodes WHERE type IN ('openai-compatible','anthropic-compatible')")
    .map(row => [row.id, publicText(row.name?.trim())]));
  return id => names.get(id) || publicText(id);
}

export function keyDirectory(db) {
  const keys = new Map();
  for (const row of db.all("SELECT id,name,description,owner,project,key_version,key_ciphertext FROM apiKeys")) {
    const raw = decryptKey(db, row);
    if (raw) keys.set(fingerprint(raw), { id: publicText(row.id), name: publicText(row.name), ...publicKeyOwnership(row) });
  }
  for (const row of db.all(`SELECT h.fingerprint,k.id,k.name,k.description,k.owner,k.project FROM retiredKeyFingerprints h
      JOIN apiKeys k ON k.id=h.keyId`)) {
    keys.set(row.fingerprint, { id: publicText(row.id), name: publicText(row.name), ...publicKeyOwnership(row) });
  }
  return keys;
}

export const failed = "CASE WHEN coalesce(status,'ok') IN ('ok','success') THEN 0 ELSE 1 END";
export const category = `CASE WHEN json_extract(meta,'$.errorCategory') IN
  (${Object.values(ERROR_CATEGORY).map(v => "'" + v + "'").join(",")}) THEN json_extract(meta,'$.errorCategory') END`;
export const numeric = (col, path) => `CASE WHEN json_type(${col}, '$.${path}') IN ('integer','real')
  AND json_extract(${col}, '$.${path}') >= 0 THEN json_extract(${col}, '$.${path}') END`;
export const latency = numeric("meta", "latencyMs");
export const usageKind = "CASE WHEN json_valid(meta) THEN json_extract(meta,'$.usageKind') END";
export const usageReportedFalse = "CASE WHEN json_valid(meta) THEN json_type(meta,'$.usageReported')='false' END";
export const costStatus = "CASE WHEN json_valid(meta) THEN json_extract(meta,'$.costStatus') END";
export const pendingCost = `${costStatus} = 'pending'`;
const tariffMatched = "CASE WHEN json_valid(meta) THEN json_extract(meta,'$.pricing.matched') END";
export const missingTariff = `(${pendingCost} OR (coalesce(${costStatus},'unknown')='unknown' AND ${tariffMatched}=0))`;
export const unknownCost = `CASE WHEN ${costStatus} IS NULL THEN (${tariffMatched}=0 OR ${usageReportedFalse})
  ELSE ${costStatus} NOT IN ('priced','free','zero') END`;
export const costCoverageColumns = `coalesce(${unknownCost},0) AS unknownCosts, coalesce(${pendingCost},0) AS pendingCosts`;
const excludedUsage = `${usageKind} IN ('missing','estimated') OR ${usageReportedFalse}
  OR CASE WHEN json_valid(tokens) THEN json_type(tokens,'$.estimated')='true' END`;
const tokenValue = (...paths) => {
  const values = paths.map(path => numeric("tokens", path));
  const value = values.length === 1 ? values[0] : `coalesce(${values.join(",")})`;
  return `CASE WHEN json_valid(tokens) THEN ${value} END`;
};
const measured = value => `CASE WHEN ${excludedUsage} THEN NULL ELSE ${value} END`;
// Older rows only guarantee the flattened counters. Classified measurements
// use the raw directions, where an omitted field differs from a reported zero.
const direction = (legacyColumn, ...paths) =>
  `CASE WHEN ${usageKind} IN ('reported','partial') THEN ${tokenValue(...paths)} ELSE ${legacyColumn} END`;
export const measuredUsageColumns = `
  ${measured(direction("promptTokens", "prompt_tokens", "input_tokens"))} AS inputTokens,
  ${measured(direction("completionTokens", "completion_tokens", "output_tokens"))} AS outputTokens,
  ${measured(tokenValue("cached_tokens", "cache_read_input_tokens", "prompt_tokens_details.cached_tokens", "input_tokens_details.cached_tokens"))} AS cachedTokens,
  ${measured(tokenValue("cache_creation_input_tokens"))} AS cacheWrittenTokens,
  ${measured(tokenValue("cache_creation_1h_input_tokens"))} AS cacheWritten1h,
  ${measured(tokenValue("reasoning_tokens", "completion_tokens_details.reasoning_tokens", "output_tokens_details.reasoning_tokens"))} AS reasoningTokens`;

export function rangeFilter({ from, to }) {
  return from === null ? { where: "1=1", params: [] } :
    { where: "timestamp >= ? AND timestamp < ?", params: [from, to] };
}

// Use current ownership for every fingerprint, including retired key versions.
export function reportFilter(range, directory) {
  const filter = rangeFilter(range);
  if (range.project != null) {
    const refs = [...directory].filter(([, key]) => key.project === range.project).map(([ref]) => ref);
    filter.where += " AND apiKey IN (SELECT value FROM json_each(?))";
    filter.params.push(JSON.stringify(refs));
  }
  return filter;
}
