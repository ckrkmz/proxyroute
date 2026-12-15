import fs from "node:fs";
import { lookupCatalogPricing } from "./catalogPricing.js";
import snapshot from "./pricingSnapshot.json" with { type: "json" };

export const PRICING_VERSION = 1;

// Cache the parsed live catalog until the file's mtime changes.
export function createCatalogPricingReader(file) {
  let cache = null;
  let cachedMtime = -1;

  function loadLive() {
    let mtime;
    try {
      mtime = fs.statSync(file).mtimeMs;
    } catch {
      cache = null;
      cachedMtime = -1;
      return null;
    }
    if (mtime === cachedMtime) return cache;
    cachedMtime = mtime;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
      cache = parsed?.v === PRICING_VERSION && parsed.providers ? parsed : null;
    } catch {
      cache = null;
    }
    return cache;
  }

  return {
    invalidatePricingCatalog() {
      cachedMtime = -1;
    },
    getCatalogPricing(provider, model) {
      const live = loadLive();
      if (live) {
        const hit = lookupCatalogPricing(live, provider, model);
        if (hit) return { ...hit, source: "models.dev", syncedAt: live.syncedAt || null };
      }
      const hit = lookupCatalogPricing(snapshot, provider, model);
      return hit ? { ...hit, source: "snapshot", syncedAt: snapshot.syncedAt || null } : null;
    },
    getPricingCatalogInfo() {
      const live = loadLive();
      return {
        live: live ? { syncedAt: live.syncedAt || null, providers: Object.keys(live.providers).length } : null,
        snapshot: { syncedAt: snapshot.syncedAt || null, providers: Object.keys(snapshot.providers || {}).length },
      };
    },
  };
}
