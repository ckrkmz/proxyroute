import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { compatibleAlias, isModelId } from "../../../open-sse/providers/catalogPricing.js";
import { hasBaseRates, hasTokenUnit, isContextThreshold, isRate, isRecord, own, RATE_NAMES } from "../../../open-sse/providers/pricingRates.js";

export const SOURCE_URLS = Object.freeze({
  "models.dev": "https://models.dev/api.json",
  litellm: "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json",
});
export const FETCH_TIMEOUT_MS = 60_000;
const MAX_BYTES = 32 * 1024 * 1024;
const DAY = 24 * 60 * 60_000;

export class SourceError extends Error {
  constructor(code, { status, retryAfter } = {}) {
    super(code);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

export function safeEtag(value) {
  return typeof value === "string" && value.length <= 1024 && /^(?:W\/)?"[\x21\x23-\x7e]*"$/.test(value)
    ? value : null;
}

async function readBody(response) {
  if (!response.body || Number(response.headers.get("content-length")) > MAX_BYTES) {
    throw new SourceError("invalid-data");
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) throw new SourceError("invalid-data");
      chunks.push(value);
    }
    return Buffer.concat(chunks, size);
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  }
}

export async function fetchSource(source, previousEtag) {
  const url = own(SOURCE_URLS, source);
  if (!url) throw new SourceError("invalid-data");
  const headers = { accept: "application/json" };
  const tag = safeEtag(previousEtag);
  if (tag) headers["if-none-match"] = tag;
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new SourceError("timeout"));
          controller.abort();
        }, FETCH_TIMEOUT_MS);
      }),
      (async () => {
        const response = await fetch(url, {
          headers, redirect: "error", credentials: "omit", cache: "no-store", signal: controller.signal,
          strictTls: true,
        });
        const etag = safeEtag(response.headers.get("etag"));
        if (response.redirected) throw new SourceError("http");
        if (response.status === 304 && tag) {
          if (etag && etag.replace(/^W\//, "") !== tag.replace(/^W\//, "")) throw new SourceError("validation");
          return { unchanged: true, etag: etag ?? tag };
        }
        if (response.status !== 200) {
          const value = response.headers.get("retry-after");
          const delay = /^\d+$/.test(value ?? "") ? Number(value) * 1000 : Date.parse(value) - Date.now();
          throw new SourceError("http", {
            status: response.status,
            retryAfter: response.status === 429 || response.status === 503 ? Math.min(DAY, Math.max(0, delay || 0)) : 0,
          });
        }
        const bytes = await readBody(response);
        let raw;
        try {
          raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        } catch {
          throw new SourceError("parse");
        }
        if (!isRecord(raw)) throw new SourceError("invalid-data");
        return { raw, etag, contentHash: createHash("sha256").update(bytes).digest("hex") };
      })(),
    ]);
  } catch (error) {
    throw error instanceof SourceError ? error : new SourceError("network");
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

export function readJson(file) {
  try {
    if (fs.statSync(file).size > MAX_BYTES) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, JSON.stringify(value) + "\n", { flag: "wx", mode: 0o600, flush: true });
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function validRates(row) {
  return Object.keys(RATE_NAMES).every(key => !Object.hasOwn(row, key) || isRate(row[key]));
}

function validSchedule(row) {
  if (!hasBaseRates(row) || !hasTokenUnit(row, "usd_per_million_tokens") || !validRates(row)) return false;
  return row.tiers === undefined || (Array.isArray(row.tiers) && row.tiers.every(
    (tier, index) => isContextThreshold(tier?.above) && (index === 0 || tier.above > row.tiers[index - 1].above) &&
      hasTokenUnit(tier, "usd_per_million_tokens") && validRates(tier),
  ));
}

export function validProviders(providers) {
  return isRecord(providers) && Object.keys(providers).length > 0 && Object.entries(providers).every(
    ([provider, rows]) => isModelId(provider) && !provider.includes("/") && isRecord(rows) && Object.keys(rows).length > 0 &&
      Object.entries(rows).every(([id, row]) => isModelId(id) && validSchedule(row) &&
        (row.aliasOf === undefined || (compatibleAlias(id, row.aliasOf) && validSchedule(own(rows, row.aliasOf)) &&
          own(rows, row.aliasOf).aliasOf === undefined)) &&
        (row.serviceTiers === undefined || (isRecord(row.serviceTiers) && Object.values(row.serviceTiers).every(validSchedule)))),
  );
}

// Only prices enter tariff history. A local v2 reader file can also carry DB provenance.
export function withoutProvenance(providers) {
  const numeric = row => Object.fromEntries(Object.keys(RATE_NAMES)
    .filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]]));
  function schedule(row) {
    return {
      ...numeric(row),
      ...(row.tiers && { tiers: row.tiers.map(tier => ({ above: tier.above, ...numeric(tier) })) }),
    };
  }
  return Object.fromEntries(Object.entries(providers).map(([provider, rows]) => [
    provider, Object.fromEntries(Object.entries(rows).map(([id, row]) => [id, {
      ...schedule(row),
      ...(row.aliasOf && { aliasOf: row.aliasOf }),
      ...(row.serviceTiers && {
        serviceTiers: Object.fromEntries(Object.entries(row.serviceTiers).map(([name, tier]) => [name, schedule(tier)])),
      }),
    }])),
  ]));
}

function coversSchedule(previous, next) {
  return hasBaseRates(next) && Object.keys(RATE_NAMES).every(key => previous[key] === undefined || next[key] !== undefined) &&
    (previous.tiers ?? []).every(tier => {
      const replacement = next.tiers?.find(row => row.above === tier.above);
      return replacement && Object.keys(RATE_NAMES).every(key => tier[key] === undefined || replacement[key] !== undefined);
    });
}

export function isBulkLoss(total, lost) {
  // A single surviving product is enough to apply a sound update in a small catalog.
  return lost > 0 && (lost === total || (lost > 1 && lost / total >= 0.2));
}

export function mergeCoverage(previous, next) {
  let total = 0;
  let missing = 0;
  let incomplete = 0;
  const retained = [];
  const providers = Object.assign(Object.create(null), Object.fromEntries(
    Object.entries(next).map(([provider, rows]) => [provider, Object.assign(Object.create(null), rows)]),
  ));
  for (const [provider, rows] of Object.entries(previous ?? {})) {
    for (const [id, old] of Object.entries(rows)) {
      total++;
      const row = own(own(next, provider), id);
      if (!row) missing++;
      else if (!coversSchedule(old, row) || Object.entries(old.serviceTiers ?? {}).some(
        ([tier, schedule]) => !coversSchedule(schedule, own(row.serviceTiers, tier)),
      )) incomplete++;
      else continue;
      (providers[provider] ??= Object.create(null))[id] = old;
      retained.push([provider, id]);
    }
  }
  return { providers, retained, loss: { missing, incomplete, bulk: isBulkLoss(total, missing + incomplete) } };
}

export function coverageLoss(previous, next) {
  return mergeCoverage(previous, next).loss;
}
