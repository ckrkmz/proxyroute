import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Both modules read their file path from DATA_DIR at import time, so the temp
// data dir has to be in place before the first import.
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-catalog-"));
const previousDataDir = process.env.DATA_DIR;
process.env.DATA_DIR = dataDir;
const catalogFile = path.join(dataDir, "model-catalog.json");

// One upstream record per gateway: the same short id means different things to
// different vendors, which is what used to leak capabilities across providers.
const upstream = {
  zai: { models: { "glm-4.6v": { modalities: { input: ["text", "image"] } } } },
  // two local ids alias this one upstream provider
  zhipuai: { models: { "glm-5-canary": { modalities: { input: ["text", "image", "pdf"] } } } },
  moonshotai: { models: { "kimi-k3": { modalities: { input: ["text"] } } } },
  kilo: { models: { "kilo-auto/efficient": { modalities: { input: ["text", "image"] } } } },
};
// The registry snapshot the sync feeds build(): local ids, with the capabilities
// the tables resolve on their own.
const entries = [
  { provider: "glm", model: "glm-4.6v", current: { contextWindow: 200000, maxOutput: 128000 } },
  { provider: "glm-cn", model: "glm-5-canary", current: { contextWindow: 200000, maxOutput: 128000 } },
  { provider: "zhipu", model: "glm-5-canary", current: { contextWindow: 200000, maxOutput: 128000 } },
  { provider: "kimi", model: "kimi-k3", current: { contextWindow: 128000, maxOutput: 32000 } },
];

let build, getCatalogModalities, invalidateCatalog, capabilities;

beforeAll(async () => {
  ({ build } = await import("../../src/lib/modelCatalog/sync.js"));
  // the builder is exercised directly; a missing export must fail loudly here
  // rather than skip every case below
  expect(typeof build).toBe("function");
  const { models, providers } = build(upstream, entries);
  fs.writeFileSync(catalogFile, JSON.stringify({ v: 2, models, providers }));
  ({ getCatalogModalities, invalidateCatalog } = await import("../../open-sse/providers/catalogOverride.js"));
  capabilities = await import("../../open-sse/providers/capabilities.js");
});

afterAll(() => {
  if (previousDataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

async function withCatalogSync(modelsTag, test) {
  const key = Symbol.for("proxyroute.modelCatalogSync");
  const previousSync = globalThis[key];
  const previousDb = globalThis._dbAdapter;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-catalog-sync-"));
  const hooks = new Map(["beforeExit", "SIGINT", "SIGTERM"].map(event => [event, process.listeners(event)]));
  delete globalThis[key];
  delete globalThis._dbAdapter;
  vi.stubEnv("DATA_DIR", dir);
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-12-30T00:00:00Z"));
  vi.resetModules();
  const pricedUpstream = {
    ...upstream,
    zai: { models: { "glm-4.6v": { ...upstream.zai.models["glm-4.6v"], cost: { input: 1, output: 2 } } } },
  };
  const liteLLM = {
    "gpt-catalog-fixture": {
      mode: "chat", litellm_provider: "openai", input_cost_per_token: 0.000001, output_cost_per_token: 0.000002,
    },
  };
  const response = (url, modelsTag) => url === "https://models.dev/api.json"
    ? Response.json(pricedUpstream, { headers: { etag: modelsTag } })
    : Response.json(liteLLM, { headers: { etag: '"lite"' } });
  const fetchMock = vi.fn(async url => response(url, modelsTag));
  vi.stubGlobal("fetch", fetchMock);
  try {
    const { syncModelCatalog } = await import("../../src/lib/modelCatalog/sync.js");
    expect((await syncModelCatalog()).status).toBe("updated");
    fetchMock.mockClear();
    vi.setSystemTime(new Date(Date.now() + 60_000));
    await test({ fetchMock, response, syncModelCatalog, file: path.join(dir, "model-catalog.json") });
  } finally {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    globalThis._dbAdapter?.instance?.close();
    if (previousDb) globalThis._dbAdapter = previousDb;
    else delete globalThis._dbAdapter;
    globalThis[key] = previousSync;
    for (const [event, existing] of hooks) {
      for (const listener of process.listeners(event)) {
        if (!existing.includes(listener)) process.removeListener(event, listener);
      }
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("model catalog", () => {
  it("keys modalities by gateway and writes no model-only key", () => {
    const { models } = build(upstream, entries);
    // upstream "zai" is filed under the local id requests arrive with...
    expect(models["glm:glm-4.6v"]).toEqual({ vision: true });
    // ...and under its upstream name, because a custom provider node can carry
    // that name without being in the registry snapshot
    expect(models["zai:glm-4.6v"]).toEqual({ vision: true });
    expect(models["kilo:efficient"]).toEqual({ vision: true });
    // the vendor-stripped key is what used to be shared with every other gateway
    expect(models["glm-4.6v"]).toBeUndefined();
    expect(models["efficient"]).toBeUndefined();
    // a gateway that only declares text has nothing to contribute
    expect(models["kimi:kimi-k3"]).toBeUndefined();
  });

  it("files an upstream provider under every local id that aliases it", () => {
    const { models } = build(upstream, entries);
    // glm-cn and zhipu are both zhipuai upstream; neither may be dropped
    expect(models["glm-cn:glm-5-canary"]).toEqual({ vision: true, pdf: true });
    expect(models["zhipu:glm-5-canary"]).toEqual({ vision: true, pdf: true });
    expect(models["zhipuai:glm-5-canary"]).toEqual({ vision: true, pdf: true });
    expect(getCatalogModalities("glm-cn", "glm-5-canary")).toEqual({ vision: true, pdf: true });
    expect(getCatalogModalities("zhipu", "glm-5-canary")).toEqual({ vision: true, pdf: true });
  });

  it("does not hand a router mode another vendor's modalities", () => {
    // kilo's "efficient" is a real model; another gateway's "efficient" is a mode
    expect(getCatalogModalities("kilo", "kilo-auto/efficient")).toEqual({ vision: true });
    expect(getCatalogModalities("kilo-gateway", "kilo-auto/efficient")).toBeNull();
    expect(getCatalogModalities("qoder", "efficient")).toBeNull();
  });

  it("resolves a gateway the file was written for, and nobody else", () => {
    expect(getCatalogModalities("glm", "glm-4.6v")).toEqual({ vision: true });
    expect(getCatalogModalities("zai", "glm-4.6v")).toEqual({ vision: true });
    expect(getCatalogModalities("unrelated", "glm-4.6v")).toBeNull();
    expect(getCatalogModalities(undefined, "glm-4.6v")).toBeNull();
  });

  it("passes the gateway to the catalog reader when refining", () => {
    const seen = [];
    capabilities.setCatalogSource({
      getModalities: (provider) => {
        seen.push(provider);
        return provider === "gateway-a" ? { vision: true } : null;
      },
      getLimits: () => null,
    });
    try {
      // "*laguna*" resolves from the pattern table, so refine() runs
      expect(capabilities.getCapabilitiesForModel("gateway-a", "laguna-9-preview").vision).toBe(true);
      expect(capabilities.getCapabilitiesForModel("gateway-b", "laguna-9-preview").vision).toBe(false);
      expect(seen).toContain("gateway-a");
    } finally {
      capabilities.setCatalogSource(null);
    }
  });

  it("shares the installed source with every copy of the module", async () => {
    const source = {
      getModalities: (provider) => (provider === "gateway-a" ? { vision: true } : null),
      getLimits: () => null,
    };
    capabilities.setCatalogSource(source);
    try {
      // The server bundles this module into more than one chunk and the startup
      // hook only runs in one of them, so the slot has to be process-wide.
      expect(globalThis.__prCatalogSource).toBe(source);
      const other = await import("../../open-sse/providers/capabilities.js?copy=2");
      expect(other.getCapabilitiesForModel).not.toBe(capabilities.getCapabilitiesForModel);
      // ...and that second copy resolves through the source it never installed
      expect(other.getCapabilitiesForModel("gateway-a", "laguna-9-preview").vision).toBe(true);
    } finally {
      capabilities.setCatalogSource(null);
    }
    expect(globalThis.__prCatalogSource).toBeNull();
  });

  it("detaches the source from a copy that already resolved through it", async () => {
    capabilities.setCatalogSource({
      getModalities: (provider) => (provider === "gateway-a" ? { vision: true } : null),
      getLimits: () => null,
    });
    const other = await import("../../open-sse/providers/capabilities.js?copy=3");
    try {
      expect(other.getCapabilitiesForModel("gateway-a", "laguna-9-preview").vision).toBe(true);
    } finally {
      capabilities.setCatalogSource(null);
    }
    // the sync resets the source before rebuilding; a copy that has read the
    // slot once must not keep serving the uninstalled reader
    expect(other.getCapabilitiesForModel("gateway-a", "laguna-9-preview").vision).toBe(false);
  });
});

describe("catalog schema", () => {
  it("ignores a file written before the keys were scoped", () => {
    const scoped = fs.readFileSync(catalogFile);
    // v1: flat model keys, which is exactly the shape that collided
    fs.writeFileSync(catalogFile, JSON.stringify({ v: 1, models: { "kimi-k3": { vision: true } }, providers: {} }));
    invalidateCatalog();
    expect(getCatalogModalities("kimi", "kimi-k3")).toBeNull();
    fs.writeFileSync(catalogFile, scoped);
    invalidateCatalog();
  });

  it("rebuilds an older-schema file instead of trusting its etag", async () => {
    await withCatalogSync('W/"old"', async ({ fetchMock, response, syncModelCatalog, file }) => {
      fs.writeFileSync(file, JSON.stringify({ v: 1, etag: 'W/"old"', models: {}, providers: {} }));
      fetchMock.mockImplementation(async url => response(url, 'W/"new"'));
      expect((await syncModelCatalog()).status).toBe("updated");
      expect(fetchMock.mock.calls.map(([, options]) => options.headers["if-none-match"]))
        .toEqual([undefined, '"lite"']);
      const written = JSON.parse(fs.readFileSync(file, "utf8"));
      expect(written.v).toBe(2);
      expect(written.models["glm:glm-4.6v"]).toEqual({ vision: true });
    });
  });

  it("asks upstream for a 304 once the file is current", async () => {
    await withCatalogSync('W/"new"', async ({ fetchMock, syncModelCatalog }) => {
      fetchMock.mockImplementation(async () => new Response(null, { status: 304 }));
      expect((await syncModelCatalog()).status).toBe("unchanged");
      expect(fetchMock.mock.calls.map(([, options]) => options.headers["if-none-match"]))
        .toEqual(['W/"new"', '"lite"']);
    });
  });
});
