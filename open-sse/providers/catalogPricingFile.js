// Server-side reader for the daily models.dev sync, with a bundled fallback.
import path from "node:path";
import { DATA_DIR } from "@/lib/dataDir.js";
import { createCatalogPricingReader } from "./catalogPricingReader.js";

export { PRICING_VERSION } from "./catalogPricingReader.js";
export const PRICING_FILE = path.join(DATA_DIR, "model-pricing.json");
export const { getCatalogPricing, getPricingCatalogInfo, invalidatePricingCatalog } = createCatalogPricingReader(PRICING_FILE);
