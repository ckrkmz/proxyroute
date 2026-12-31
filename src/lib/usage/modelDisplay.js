import { isModelId } from "../../../open-sse/providers/catalogPricing.js";
import { EFFORT_LEVELS } from "../../../open-sse/translator/concerns/thinking.js";
import { stripModelContextMarker } from "../../../open-sse/utils/modelMarkers.js";

const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
const idPattern = /^(?:@cf\/)?[a-z\d_~][a-z\d_./:~+@-]*$/i;
const thinkingSuffix = new RegExp("\\((?:" + [...EFFORT_LEVELS, "none", "off", "auto", "ultra", "\\d+"].join("|") + ")\\)$", "i");
const credentialPattern = /(?:^|[/:@])(?:sk-|github_pat_|gh[pousr]_|xox[baprs]-|eyJ[\w-]*\.|usage:)/i;
const embeddedCredential = /(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{10,}|AIza[\w-]{30,}|(?:AKIA|ASIA)[a-z0-9]{16}|eyJ[\w-]{8,}(?:\.[\w-]{4,}){2}/i;
// A provider can append a deployment or version suffix to an address.
const emailPattern = /@[\w.-]+\.[a-z]{2,}/i;

export function modelId(value) {
  if (typeof value !== "string" || value.length > 200 || !isModelId(value)) return null;
  // Validate the base as well as the suffix. Keep the exact identifier for storage and lookup.
  const { model, contextMarker } = stripModelContextMarker(value);
  const withoutThinking = model.replace(thinkingSuffix, "");
  const base = contextMarker ? withoutThinking : stripModelContextMarker(withoutThinking).model;
  return idPattern.test(base) && isModelId(base) &&
    !base.includes("://") && !/(?:^|\/)(?:mailto|data|file|otpauth|usage):/i.test(base) && !/(?:^|\/)(?:[a-z]:|~)\//i.test(base) &&
    !credentialPattern.test(base) && !embeddedCredential.test(base) && !emailPattern.test(base) &&
    base.split("/").every(part => !forbiddenKeys.has(part)) ? value : null;
}

// Reports also accept whitespace around known effort suffixes. Never rewrite
// the stored identity or turn this display-only allowance into a pricing key.
export function publicModel(value) {
  if (typeof value !== "string" || value.length > 256) return null;
  const compact = value.replace(/ +(?=\()/g, "").replace(/\) +$/, ")");
  if (modelId(compact)) return value;
  // Legacy spreadsheet labels are escaped separately by the CSV writer.
  return !embeddedCredential.test(value) && /^[=+@\-\t\r][a-z0-9_]+(?:\(\))?$/i.test(value) ? value : null;
}

function publicRef(ref) {
  if (typeof ref !== "string") return null;
  const slash = ref.indexOf("/");
  return slash > 0 && modelId(ref.slice(0, slash)) && publicModel(ref.slice(slash + 1)) ? ref : null;
}

export function publicModelFields(row) {
  const copy = { ...row };
  for (const key of ["model", "rawModel", "resolvedModel", "pricingModel", "routedModel", "requestedModel", "upstreamModel"]) {
    if (key in copy) copy[key] = publicModel(copy[key]);
  }
  if (row.pricing?.ref != null) copy.pricing = { ...row.pricing, ref: publicRef(row.pricing.ref) };
  return copy;
}

export function publicHistoryRow(row) {
  const copy = publicModelFields(row);
  if (row.meta) copy.meta = publicModelFields(row.meta);
  return copy;
}

// Composite keys contain the original model even when the label is hidden.
// Use per-map ordinals to keep every counter, without a persistent identifier.
function publicBuckets(rows, pending = false) {
  let hidden = 0;
  return Object.fromEntries(Object.entries(rows).map(([key, row]) => {
    const name = pending ? key.replace(/ \([\w.-]+\)$/, "") : row.rawModel;
    const visible = publicModel(name);
    const label = visible ? key : "[hidden " + (++hidden) + "]";
    return [label, pending ? row : { ...row, rawModel: visible }];
  }));
}

export function publicStats(stats) {
  const copy = { ...stats };
  for (const group of ["byModel", "byAccount", "byApiKey", "byEndpoint"]) {
    if (stats[group]) copy[group] = publicBuckets(stats[group]);
  }
  for (const group of ["activeRequests", "recentRequests"]) {
    if (stats[group]) copy[group] = stats[group].map(publicHistoryRow);
  }
  if (stats.pending) {
    copy.pending = {
      byModel: publicBuckets(stats.pending.byModel ?? {}, true),
      byAccount: Object.fromEntries(Object.entries(stats.pending.byAccount ?? {})
        .map(([id, rows]) => [id, publicBuckets(rows, true)])),
    };
  }
  return copy;
}

export function publicUsageLog(line) {
  const fields = line.split(" | ");
  if (fields.length < 7 || fields.length > 8 || !/^(?:\d+|-)$/.test(fields[4]) || /[\r\n]/.test(line)) return "[hidden]";
  fields[1] = publicModel(fields[1]) ?? "[hidden]";
  return fields.join(" | ");
}
