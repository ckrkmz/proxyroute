import fs from "node:fs";
import { catalogModelIds, catalogRateHit, pricingTarget } from "./catalogPricing.js";
import { PRICING_VERSION, hasTokenUnit, isRecord } from "./pricingRates.js";
import snapshot from "./pricingSnapshot.json" with { type: "json" };

export { PRICING_VERSION } from "./pricingRates.js";

function isCatalog(table, source) {
  return table?.v === PRICING_VERSION && table.source === source &&
    typeof table.syncedAt === "string" && Number.isFinite(Date.parse(table.syncedAt)) &&
    isRecord(table.providers) && Object.values(table.providers).every(isRecord) &&
    hasTokenUnit(table, "usd_per_million_tokens");
}

function catalogCache(file, source) {
  let cache = null;
  let stamp = null;
  return {
    load() {
      if (!file) return null;
      try {
        const { dev, ino, size, mtimeMs, ctimeMs } = fs.statSync(file);
        const current = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}`;
        if (current !== stamp) {
          stamp = current;
          const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
          if (isCatalog(parsed, source)) cache = parsed;
        }
      } catch (error) {
        if (error.code === "ENOENT") {
          cache = null;
          stamp = null;
        }
        // Keep the last valid document if a replacement is unreadable.
      }
      return cache;
    },
    invalidate() {
      stamp = null;
    },
  };
}

const sourceInfo = table => ({
  syncedAt: table.syncedAt ?? null,
  providers: Object.keys(table.providers).length,
});

function provenance(hit, table, source) {
  return {
    ...hit,
    source,
    syncedAt: table.syncedAt ?? null,
    version: hit.version ?? table.version ?? table.syncedAt ?? String(table.v),
    validFrom: hit.validFrom ?? table.validFrom ?? table.effectiveFrom ?? null,
    validTo: hit.validTo ?? table.validTo ?? table.effectiveTo ?? null,
  };
}

const trustedSnapshot = isCatalog(snapshot, "models.dev");

export function createCatalogPricingReader(file, liteFile) {
  const modelsDev = catalogCache(file, "models.dev");
  const liteLLM = catalogCache(liteFile, "litellm");

  return {
    invalidatePricingCatalog() {
      modelsDev.invalidate();
      liteLLM.invalidate();
    },
    getCatalogPricing(provider, model, options) {
      const target = pricingTarget(provider, model);
      if (!target) return null;
      const sources = target.kind === "gateway"
        ? [modelsDev.load(), liteLLM.load()]
        : [liteLLM.load(), modelsDev.load()];
      let entries = sources.filter(Boolean).map(table => [table, catalogModelIds(table, target, model)]);
      if (target.kind === "gateway" && !model.includes("/")) {
        // A shorthand must identify one product across the gateway's sources.
        // Exact API keys can be looked up independently of shorthand.
        const exact = entries.filter(([, ids]) => ids.includes(model));
        if (exact.length) entries = exact;
        else if (new Set(entries.flatMap(([, ids]) => ids)).size > 1) return null;
      }
      for (const [table, ids] of entries) {
        if (ids.length > 1) return null;
        const hit = catalogRateHit(table, target, ids[0], options);
        if (hit) return provenance(hit, table, table.source);
      }
      if (!trustedSnapshot) return null;
      const ids = catalogModelIds(snapshot, target, model, true);
      const hit = ids.length === 1 && catalogRateHit(snapshot, target, ids[0], options);
      return hit ? provenance(hit, snapshot, "snapshot") : null;
    },
    getPricingCatalogInfo() {
      const live = modelsDev.load();
      const litellm = liteLLM.load();
      return {
        live: live ? sourceInfo(live) : null,
        litellm: litellm ? sourceInfo(litellm) : null,
        snapshot: sourceInfo(snapshot),
      };
    },
  };
}
