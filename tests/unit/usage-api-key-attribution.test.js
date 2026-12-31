import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

let tempDir;
let db;
let store;

beforeEach(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "proxyroute-api-key-"));
  fs.mkdirSync(path.join(tempDir, "home"));
  vi.stubEnv("HOME", path.join(tempDir, "home"));
  vi.stubEnv("DATA_DIR", path.join(tempDir, "data"));
  vi.stubEnv("MODEL_CATALOG_SYNC", "off");
  vi.resetModules();
  db = await import("@/lib/db/index.js");
  store = await (await import("@/lib/db/driver.js")).getAdapter();
});

afterEach(() => {
  vi.useRealTimers();
  store?.close();
  store = null;
  delete global._dbAdapter;
  delete global._recentRing;
  vi.unstubAllEnvs();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

describe("Usage stats API key attribution", () => {
  it("keeps legacy cost coverage incomplete when new usage shares its local day", async () => {
    const key = await db.createApiKey("Mixed coverage", "fixture");
    const legacy = "coverage-legacy-fixture";
    const pending = "coverage-new-fixture";
    const entry = { provider: "gemini", apiKey: key.key, timestamp: new Date().toISOString(),
      endpoint: "/v1/chat/completions", tokens: { prompt_tokens: 3, completion_tokens: 2 },
      usageKind: "reported", usageReported: true };
    const dimensions = ["byProvider", "byModel", "byAccount", "byApiKey", "byEndpoint"];
    await db.saveRequestUsage({ ...entry, requestId: legacy, model: legacy, connectionId: legacy });
    const { dateKey, data } = store.get("SELECT dateKey, data FROM usageDaily");
    const daily = JSON.parse(data, (field, value) => ["unknownCosts", "pendingCosts"].includes(field) ? undefined : value);
    const legacyData = JSON.stringify(daily);
    store.run("UPDATE usageDaily SET data = ? WHERE dateKey = ?", [legacyData, dateKey]);
    store.run("UPDATE usageHistory SET meta = json_remove(meta, '$.dailyPendingCostCounted') WHERE requestId = ?", [legacy]);
    const incomplete = { unknownCosts: 0, pendingCosts: 0, costCoverageIncomplete: true };
    const legacyStats = await db.getUsageStats("7d");
    expect(legacyStats).toMatchObject(incomplete);
    for (const dimension of dimensions) expect(Object.values(legacyStats[dimension])).toMatchObject([incomplete]);
    expect(store.get("SELECT data FROM usageDaily").data).toBe(legacyData);

    await db.saveRequestUsage({ ...entry, requestId: pending, model: pending, connectionId: pending });
    const mixed = { unknownCosts: 1, pendingCosts: 1, costCoverageIncomplete: true };
    expect(JSON.parse(store.get("SELECT data FROM usageDaily").data)).toMatchObject(mixed);
    for (const period of ["7d", "30d", "60d", "all"]) {
      const stats = await db.getUsageStats(period);
      expect(stats).toMatchObject({ ...mixed, totalRequests: 2, totalCost: 0 });
      expect(stats.byProvider.gemini).toMatchObject(mixed);
      for (const dimension of dimensions.slice(1)) {
        const rows = Object.values(stats[dimension]);
        expect(rows.find(row => row.rawModel === legacy)).toMatchObject(incomplete);
        const newRow = rows.find(row => row.rawModel === pending);
        expect(newRow).toMatchObject({ unknownCosts: 1, pendingCosts: 1 });
        expect(newRow).not.toHaveProperty("costCoverageIncomplete");
      }
      expect(Object.values(stats.byApiKey).every(row => row.keyId === key.id)).toBe(true);
      expect((await db.getChartData(period)).filter(bucket => bucket.requests)).toMatchObject([mixed]);
    }
    expect(await db.getUsageStats("24h")).toMatchObject({ totalRequests: 2, unknownCosts: 2, pendingCosts: 2 });
  });

  it("keeps API keys with the same masked prefix in separate buckets", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-30T12:00:00.500Z"));
    const apiKeyA = "sk-machine-aaaaaa-11111111";
    const apiKeyB = "sk-machine-bbbbbb-22222222";

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyA,
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    await db.saveRequestUsage({
      provider: "openai",
      model: "gpt-4",
      connectionId: "c1",
      apiKey: apiKeyB,
      tokens: { prompt_tokens: 20, completion_tokens: 10 },
      endpoint: "/v1/chat",
      status: "ok",
    });

    const stats = await db.getUsageStats("24h");
    const apiKeyEntries = Object.values(stats.byApiKey);

    const refs = store.all("SELECT apiKey FROM usageHistory");
    expect(refs.every(r => /^usage:[0-9a-f]{64}$/.test(r.apiKey))).toBe(true);
    for (const secret of [apiKeyA, apiKeyB]) {
      expect(JSON.stringify(store.all("SELECT data FROM usageDaily"))).not.toContain(secret);
      expect(JSON.stringify(stats)).not.toContain(secret);
    }
    // Simulate a legacy raw identifier in both pre-upgrade storage formats.
    const [{ apiKey: ref }] = refs;
    store.run("UPDATE usageHistory SET apiKey = ? WHERE apiKey = ?", [apiKeyA, ref]);
    store.run("UPDATE usageDaily SET data = replace(data, ?, ?)", [ref, apiKeyA]);
    for (const period of ["24h", "all"]) {
      const mixed = await db.getUsageStats(period);
      expect(Object.keys(mixed.byApiKey)).toHaveLength(2);
      expect(JSON.stringify(mixed)).not.toContain(apiKeyA);
    }

    expect(apiKeyEntries).toHaveLength(2);

    expect(
      apiKeyEntries
        .map((entry) => entry.promptTokens)
        .sort((a, b) => a - b)
    ).toEqual([10, 20]);
  });

  it("keeps legacy measured counts, explicit zero and stored cost attributed to the key", async () => {
    const key = await db.createApiKey("Legacy usage", "fixture");
    const base = { provider: "gemini", apiKey: key.key, timestamp: new Date().toISOString() };
    await db.saveRequestUsage({ ...base, model: "legacy", requestId: "legacy-counts",
      tokens: { input_tokens: 5, output_tokens: 2 }, settledCost: 0.125, status: "error" });
    await db.saveRequestUsage({ ...base, model: "zero", requestId: "legacy-zero",
      tokens: { input_tokens: 0, output_tokens: 0 }, status: "success" });

    // A pre-classification row can carry only the flattened counters.
    store.run("UPDATE usageHistory SET tokens = '{}', meta = '{}' WHERE requestId = 'legacy-counts'");
    for (const period of ["24h", "all"]) {
      const stats = await db.getUsageStats(period);
      expect(stats).toMatchObject({ totalRequests: 2, totalPromptTokens: 5, totalCompletionTokens: 2, totalCost: 0.125,
        inputUnreported: 0, outputUnreported: 0, usageUnreported: 0 });
      expect(Object.values(stats.byApiKey)).toMatchObject([
        { keyId: key.id, rawModel: "legacy", requests: 1, promptTokens: 5, completionTokens: 2, cost: 0.125 },
        { keyId: key.id, rawModel: "zero", requests: 1, promptTokens: 0, completionTokens: 0, cost: 0,
          inputUnreported: 0, outputUnreported: 0, usageUnreported: 0 },
      ]);
      expect(stats.recentRequests).toEqual(expect.arrayContaining([
        expect.objectContaining({ model: "legacy", promptTokens: 5, completionTokens: 2, status: "error" }),
        expect.objectContaining({ model: "zero", promptTokens: 0, completionTokens: 0, status: "success" }),
      ]));
      expect(JSON.stringify(stats)).not.toContain(key.key);
    }
  });
});
