import { getCurrentLocale, translate } from "@/i18n/runtime";
import { costMoney } from "../../pricing/format";

const counters = [
  "partialUsage", "usageUnreported", "inputUnreported", "outputUnreported", "unknownCosts", "pendingCosts",
];

export function readCoverage(row) {
  return Object.fromEntries([...counters, "costCoverageIncomplete"].map(field => [field, row[field]]));
}

export function addCoverage(target, row) {
  for (const field of counters) {
    if (row[field] != null) target[field] = (target[field] ?? 0) + row[field];
  }
  if (row.costCoverageIncomplete != null) {
    target.costCoverageIncomplete = Boolean(target.costCoverageIncomplete || row.costCoverageIncomplete);
  }
}

export function totalsRow(stats) {
  return {
    ...stats,
    requests: stats?.totalRequests ?? 0,
    promptTokens: stats?.totalPromptTokens ?? 0,
    completionTokens: stats?.totalCompletionTokens ?? 0,
    cachedTokens: stats?.totalCachedTokens ?? 0,
    cost: stats?.totalCost ?? 0,
  };
}

const allMissing = (missing, requests) => requests > 0 && missing >= requests;
const partial = "Partial";
const notMeasured = "Not measured";
const unknown = "Unknown";
const awaitingPrice = "Awaiting price";

export function directionMetric(row, value, missing) {
  if (allMissing(missing, row.requests) || value === null) return { value: null, status: notMeasured };
  return { value: value ?? 0, status: missing > 0 ? partial : null };
}

export function tokenMetric(row, value = (row.promptTokens ?? 0) + (row.completionTokens ?? 0)) {
  const { requests, usageUnreported, partialUsage, inputUnreported, outputUnreported } = row;
  const directionsMissing = allMissing(inputUnreported, requests) && allMissing(outputUnreported, requests);
  if (allMissing(usageUnreported, requests) || directionsMissing || value === null) {
    return { value: null, status: notMeasured };
  }
  const incomplete = [usageUnreported, partialUsage, inputUnreported, outputUnreported].some(count => count > 0);
  return { value, status: incomplete ? partial : null };
}

export function cachedMetric(row) {
  const metric = directionMetric(row, row.cachedTokens, row.usageUnreported);
  if (metric.value !== null && row.partialUsage > 0) metric.status = partial;
  return metric;
}

export function costMetric(row) {
  const { requests, unknownCosts, pendingCosts, costCoverageIncomplete } = row;
  const cost = row.cost ?? 0;
  if (allMissing(unknownCosts, requests)) {
    return { value: null, status: allMissing(pendingCosts, requests) ? awaitingPrice : unknown };
  }
  if (row.cost === null || (costCoverageIncomplete && cost === 0)) return { value: null, status: unknown };
  return { value: cost, status: unknownCosts > 0 || costCoverageIncomplete ? partial : null };
}

export function sharesComplete(row) {
  return !costMetric(row).status && !tokenMetric(row).status && !cachedMetric(row).status &&
    row.promptTokens !== null && row.completionTokens !== null;
}

export function unitCostMetric(row) {
  const cost = costMetric(row);
  return cost.status
    ? { value: null, status: cost.value === null ? cost.status : "Cost coverage incomplete" }
    : { value: row.requests ? cost.value / row.requests : 0, status: null };
}

export function summaryMoney(value) {
  const locale = getCurrentLocale();
  if (!Number.isFinite(value) || Math.abs(value) < 1) return costMoney(value, locale);
  return value.toLocaleString(locale, { style: "currency", currency: "USD" });
}

export function metricText(metric, formatter, tf) {
  if (metric.value === null) return translate(metric.status);
  const value = formatter(metric.value);
  return metric.status ? tf("{value} · {status}", { value, status: translate(metric.status) }) : value;
}

// Chart tabs are narrow. Give the number and its status separate lines, and
// shrink long amounts instead of clipping digits.
export function tabParts(metric, formatter) {
  const value = metric.value === null ? translate(metric.status) : formatter(metric.value);
  return {
    value,
    status: metric.value === null || !metric.status ? null : translate(metric.status),
    className: value.length > 6 ? "block whitespace-normal text-[11px] [overflow-wrap:anywhere] sm:text-[17px]" : "block",
  };
}

export function awaitingPriceText(row, tf) {
  return row.pendingCosts > 0
    ? tf("Requests awaiting a price: {count}", { count: row.pendingCosts.toLocaleString(getCurrentLocale()) })
    : null;
}

export function recentTokens(row) {
  const input = Number.isFinite(row.promptTokens) ? row.promptTokens : null;
  const output = Number.isFinite(row.completionTokens) ? row.completionTokens : null;
  if (row.usageKind === "estimated") return { status: "Estimated, not measured", total: null, split: false };
  if (row.usageKind === "missing" || (input === null && output === null)) {
    return { status: notMeasured, total: null, split: false };
  }
  const split = input !== null && output !== null;
  return {
    input,
    output,
    total: (input ?? 0) + (output ?? 0),
    split,
    status: row.usageKind === "partial" || !split ? partial : null,
  };
}

export function sumChartMetric(rows, metrics) {
  // Empty buckets don't supply a measured zero for buckets that had traffic.
  const relevant = metrics.filter((metric, i) => rows[i].requests > 0 || metric.status || metric.value > 0);
  const known = relevant.filter(metric => metric.value !== null);
  if (relevant.length && !known.length) {
    const status = relevant[0].status;
    return { value: null, status: relevant.every(metric => metric.status === status) ? status : unknown };
  }
  return {
    value: known.reduce((sum, metric) => sum + metric.value, 0),
    status: relevant.some(metric => metric.status) ? partial : null,
  };
}

export function compareValues(a, b, order) {
  if (a === b) return 0;
  if (a == null) return 1;
  if (b == null) return -1;
  return (a < b ? -1 : 1) * (order === "asc" ? 1 : -1);
}
