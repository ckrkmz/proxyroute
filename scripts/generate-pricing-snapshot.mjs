#!/usr/bin/env node
// Regenerate the bundled first-party pricing catalog from models.dev.
// Pass the path to a downloaded api.json to generate it offline.

import { fileURLToPath } from "node:url";
import { buildPricing } from "../open-sse/providers/catalogPricing.js";
import { PRICING_VERSION } from "../open-sse/providers/pricingRates.js";
import { fetchSource, readJson, validProviders, writeAtomic } from "../src/lib/modelCatalog/sources.js";

const source = "models.dev";
const input = process.argv[2];
const out = fileURLToPath(new URL("../open-sse/providers/pricingSnapshot.json", import.meta.url));

try {
  const catalog = input ? readJson(input) : (await fetchSource(source)).raw;
  const { providers } = buildPricing(catalog, []);
  if (!validProviders(providers)) throw new Error("Invalid pricing catalog");

  writeAtomic(out, { v: PRICING_VERSION, source, syncedAt: new Date().toISOString(), providers });
  const count = Object.values(providers).reduce((total, rows) => total + Object.keys(rows).length, 0);
  console.log(`pricingSnapshot.json — ${Object.keys(providers).length} vendors, ${count} models`);
} catch {
  console.error("Could not generate pricingSnapshot.json");
  process.exitCode = 1;
}
