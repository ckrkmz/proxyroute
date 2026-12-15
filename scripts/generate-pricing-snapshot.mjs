#!/usr/bin/env node
// Regenerate open-sse/providers/pricingSnapshot.json from models.dev.
// Only first-party vendor list prices are bundled (OpenAI, Anthropic, Google …);
// gateway prices come from the daily runtime sync.
//
//   node scripts/generate-pricing-snapshot.mjs            # fetch models.dev
//   node scripts/generate-pricing-snapshot.mjs api.json   # use a local copy

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildPricing } from "../open-sse/providers/catalogPricing.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "open-sse/providers/pricingSnapshot.json");

const source = process.argv[2];
const catalog = source
  ? JSON.parse(fs.readFileSync(source, "utf8"))
  : await (await fetch("https://models.dev/api.json", { signal: AbortSignal.timeout(60000) })).json();

const { providers } = buildPricing(catalog, []);
const snapshot = { v: 1, source: "models.dev", syncedAt: new Date().toISOString().slice(0, 10), providers };
fs.writeFileSync(out, JSON.stringify(snapshot) + "\n");
const models = Object.values(providers).reduce((n, t) => n + Object.keys(t).length, 0);
console.log(`pricingSnapshot.json: ${Object.keys(providers).length} vendors, ${models} models, ${(fs.statSync(out).size / 1024).toFixed(1)}KB`);
