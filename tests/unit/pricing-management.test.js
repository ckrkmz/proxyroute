import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";
import registry from "open-sse/providers/registry/index.js";

const mock = vi.hoisted(() => ({
  settings: vi.fn(), beginAudit: vi.fn(), finishAudit: vi.fn(), describeAudit: vi.fn(),
  getSyncState: vi.fn(), syncModelCatalog: vi.fn(), catalogInfo: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: mock.settings }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async token => {
    if (token === "initial") return { role: "admin", mustChangePassword: true };
    return ["admin", "viewer"].includes(token) ? { role: token } : null;
  },
}));
vi.mock("@/lib/observability/audit.js", () => ({
  beginAudit: mock.beginAudit, finishAudit: mock.finishAudit, describeAudit: mock.describeAudit,
}));
vi.mock("@/lib/modelCatalog/sync.js", () => ({
  getSyncState: mock.getSyncState, syncModelCatalog: mock.syncModelCatalog,
}));
vi.mock("open-sse/providers/catalogPricingFile.js", async importOriginal => ({
  ...await importOriginal(), getPricingCatalogInfo: mock.catalogInfo,
}));

const base = "https://router.example.test";
const pricingPath = "/api/pricing";
const overviewPath = "/api/pricing/overview";
const syncPath = "/api/models/catalog-sync";
const provider = "openrouter";
const model = "lab/model:tee";
const free = "lab/model:free";
const now = "2026-12-30T12:00:00.000Z";
const since = "2026-12-01T00:00:00.000Z";
const old = "2026-10-30T12:00:00.000Z";
const privateValue = "sk-fixture-secret /private/catalog.json";
const rates = { input: 2, output: 3, cache_creation_1h: 0 };
let dir, db, pricing, overview, catalogSync, proxy, usage, tariffHistory, catalogFile;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "proxyroute-pricing-management-"));
  const home = join(dir, "home");
  mkdirSync(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("DATA_DIR", join(dir, "data"));
  vi.stubEnv("MODEL_CATALOG_SYNC", "off");
  vi.stubEnv("BASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
  vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "");

  ({ proxy } = await import("@/dashboardGuard"));
  ({ CATALOG_FILE: catalogFile } = await import("open-sse/providers/catalogOverride.js"));
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  pricing = await import("@/app/api/pricing/route.js");
  overview = await import("@/app/api/pricing/overview/route.js");
  catalogSync = await import("@/app/api/models/catalog-sync/route.js");
  usage = await import("@/lib/db/repos/usageRepo.js");
  tariffHistory = await import("@/lib/db/repos/tariffHistoryRepo.js");
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(now));
  vi.resetAllMocks();
  mock.settings.mockResolvedValue({ requireLogin: true, baseUrl: base });
  mock.beginAudit.mockResolvedValue({ open: true });
  mock.getSyncState.mockReturnValue({ running: false, scheduled: false, sources: {} });
  mock.catalogInfo.mockReturnValue({ live: null, snapshot: { syncedAt: since, providers: 10 } });
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("Unexpected network call"); }));
  db.run("DELETE FROM usageHistory");
  db.run("DELETE FROM usageDaily");
  db.run("DELETE FROM tariffCurrent");
  db.run("DELETE FROM tariffVersions");
  db.run("DELETE FROM tariffSourceState");
  rmSync(catalogFile, { force: true });
});

afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(() => {
  db?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

function request(path, method = "GET", { token = "admin", body, origin = base } = {}) {
  const headers = { host: new URL(base).host, origin };
  if (token) headers.cookie = `auth_token=${token}`;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new NextRequest(base + path, { method, headers, body });
}

async function check(response, status) {
  expect(response.status).toBe(status);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body = await response.json();
  expect(JSON.stringify(body)).not.toMatch(/sk-fixture-secret|\/private\/|fixture-etag|fixture-connection|fixture-team/);
  return body;
}

const modelQuery = (id = model) => new URLSearchParams({ provider, model: id });
const patchRequest = body => request(pricingPath, "PATCH", { body: JSON.stringify(body) });

it.each([["", 401], ["revoked", 401], ["initial", 401], ["viewer", 403]])(
  "denies every handler before pricing reads, audit writes or refresh for token %j", async (token, status) => {
    const read = vi.spyOn(db, "all");
    const write = vi.spyOn(db, "run");
    for (const [handler, method, path] of [
      [pricing.GET, "GET", pricingPath], [pricing.PATCH, "PATCH", pricingPath],
      [pricing.DELETE, "DELETE", `${pricingPath}?${modelQuery()}`], [overview.GET, "GET", overviewPath],
      [catalogSync.GET, "GET", syncPath], [catalogSync.POST, "POST", syncPath],
    ]) {
      await check(await handler(request(path, method, { token })), status);
    }
    for (const spy of [read, write, mock.beginAudit, mock.getSyncState, mock.catalogInfo, mock.syncModelCatalog]) {
      expect(spy).not.toHaveBeenCalled();
    }
  },
);

it("preserves the dashboard origin policy and refuses refresh if audit storage is unavailable", async () => {
  const denied = await proxy(request(syncPath, "POST", { origin: "https://foreign.example.test" }));
  expect(denied.status).toBe(403);
  expect(mock.syncModelCatalog).not.toHaveBeenCalled();
  expect(mock.beginAudit).not.toHaveBeenCalled();

  mock.beginAudit.mockRejectedValueOnce(new Error(privateValue));
  await check(await catalogSync.POST(request(syncPath, "POST")), 503);
  expect(mock.syncModelCatalog).not.toHaveBeenCalled();
});

it("keeps the old numeric pricing table and creates, edits and resets exact variants", async () => {
  const body = { [provider]: { [model]: rates, [free]: { input: 0, output: 0 } } };
  expect(await check(await pricing.PATCH(patchRequest(body)), 200)).toMatchObject(body);
  const revised = { ...rates, cache_creation_1h: 4.5 };
  expect(await check(await pricing.PATCH(patchRequest({ [provider]: { [model]: revised } })), 200))
    .toMatchObject({ [provider]: { [model]: revised, [free]: body[provider][free] } });
  const stored = await check(await pricing.GET(request(pricingPath)), 200);
  expect(stored[provider][model]).toEqual(revised);
  const reset = await check(await pricing.DELETE(request(`${pricingPath}?${modelQuery()}`, "DELETE")), 200);
  expect(reset[provider][model]).toBeUndefined();
  expect(reset[provider][free]).toEqual(body[provider][free]);
  expect(mock.beginAudit.mock.calls.map(([, action]) => action)).toEqual(["pricing.update", "pricing.update", "pricing.reset"]);
  expect(mock.finishAudit.mock.calls.map(([, , result]) => result)).toEqual(["success", "success", "success"]);
  await pricing.DELETE(request(`${pricingPath}?${modelQuery(free)}`, "DELETE"));
});

it("rejects malformed writes atomically and never resets a provider or the whole table", async () => {
  await check(await pricing.PATCH(patchRequest({ [provider]: { [model]: rates } })), 200);
  const write = vi.spyOn(db, "run");
  for (const body of [
    "{invalid", "[]", "{}", '{"openrouter":[]}', '{"openrouter":{}}', '{"__proto__":{"bad":{"input":1,"output":2}}}',
    JSON.stringify({ [provider]: { [model]: rates, "lab/bad model": rates } }),
    JSON.stringify({ [provider]: { [model]: { input: 0 } } }),
    JSON.stringify({ [provider]: { [model]: { ...rates, output: -1 } } }),
    JSON.stringify({ [provider]: { [model]: { ...rates, output: "1" } } }),
    JSON.stringify({ [provider]: { [model]: { ...rates, output: 1_000_001 } } }),
    JSON.stringify({ [provider]: { [model]: { ...rates, secret: privateValue } } }),
  ]) {
    await check(await pricing.PATCH(request(pricingPath, "PATCH", { body })), 400);
  }
  for (const query of ["", "?provider=openrouter", "?model=lab%2Fmodel%3Atee", "?provider=openrouter&model=",
    "?provider=openrouter&model=%20", "?provider=openrouter&model=..%2Fescape",
    "?provider=openrouter&model=%", "?provider=openrouter&model=constructor",
    `?${modelQuery()}&model=lab%2Fother`, `?${modelQuery()}&provider=other`, `?${modelQuery()}&all=true`]) {
    await check(await pricing.DELETE(request(pricingPath + query, "DELETE")), 400);
  }
  expect(write).not.toHaveBeenCalled();
  expect((await check(await pricing.GET(request(pricingPath)), 200))[provider][model]).toEqual(rates);
  expect(mock.finishAudit.mock.calls.slice(1).every(([, , status]) => status === "failure")).toBe(true);
  await pricing.DELETE(request(`${pricingPath}?${modelQuery()}`, "DELETE"));
});

it("validates pagination and estimate selection before any repository or status reads", async () => {
  const read = vi.spyOn(db, "all");
  for (const query of [
    "limit=0", "limit=251", "limit=1.5", "limit=1e1", "limit=1&limit=2", "offset=-1",
    "offset=9007199254740992", "offset=", "estimateOffset=0", "provider=openrouter", "unknown=x",
    `${modelQuery()}&serviceTier=`, `${modelQuery()}&serviceTier=__proto__`, `${modelQuery()}&estimateLimit=251`,
    `${modelQuery()}&estimateOffset=-1`, `${modelQuery()}&model=__proto__`,
  ]) await check(await overview.GET(request(`${overviewPath}?${query}`)), 400);
  expect(read).not.toHaveBeenCalled();
  expect(mock.getSyncState).not.toHaveBeenCalled();
});

async function record(id, overrides = {}) {
  await usage.saveRequestUsage({
    requestId: id, timestamp: now, provider, model, resolvedModel: model,
    connectionId: "fixture-connection", apiKey: "sk-fixture-secret",
    usageKind: "reported", usageReported: true,
    tokens: { prompt_tokens: 1000, completion_tokens: 200 },
    meta: { teamId: "fixture-team" },
    ...overrides,
  });
}

it("keeps the 30-day summary and yesterday's totals separate from paged pending usage at today's tariff", async () => {
  const requested = "lab/requested-alias";
  const selected = "lab/actual:tee";
  const unknown = "lab/no-current-tariff";
  const withTiers = { input: 6, output: 7, tiers: [{ above: 512, input: 8, cache_creation_1h: 2 }] };
  await record("recent-tier", { model: requested, resolvedModel: selected, serviceTier: "priority" });
  await record("recent-tier-second", { model: requested, resolvedModel: selected, serviceTier: "priority" });
  await record("recent-default", { model: requested, resolvedModel: unknown });
  await record("old-tier", { model: requested, resolvedModel: selected, serviceTier: "priority", timestamp: old });
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: { [requested]: { input: 3, output: 4 },
      [selected]: { input: 1, output: 2, serviceTiers: { priority: withTiers } } } },
  });
  await pricing.PATCH(patchRequest({ [provider]: { [requested]: rates } }));
  const original = db.all("SELECT cost, meta FROM usageHistory ORDER BY id");
  const read = vi.spyOn(db, "all");
  const write = vi.spyOn(db, "run");
  const params = new URLSearchParams({ provider, model: selected, serviceTier: "priority",
    limit: "1", offset: "0", estimateLimit: "1", estimateOffset: "1" });

  const result = await check(await overview.GET(request(`${overviewPath}?${params}`)), 200);
  expect(result).toMatchObject({ days: 30, catalog: { live: null, snapshot: { syncedAt: since, providers: 10 } } });
  expect(result.models).toHaveLength(1);
  const row = result.models[0];
  expect(row).toMatchObject({ provider, model: requested, requests: 3, promptTokens: 3000, completionTokens: 600,
    cost: null, costPartial: false, rates, pricing: { source: "user" },
    currentDefault: { applied: { rates, pricing: { source: "user", validFrom: now } },
      underlying: { rates: { input: 3, output: 4 }, pricing: { source: "models.dev", validFrom: now } } },
    usageVariants: [
      { resolvedModel: selected, serviceTier: "priority", requests: 2, tariffBasis: "current-tariff",
        applied: { rates: withTiers, pricing: { source: "models.dev", serviceTier: "priority",
          validFrom: now, validTo: null, apiEquivalent: false, tariffVersion: expect.any(Number) } },
        underlying: { rates: withTiers } },
      { resolvedModel: unknown, serviceTier: null, requests: 1, applied: { rates: null } },
    ],
  });
  expect(result.pending).toMatchObject({ scope: "all-retained-history", limit: 1, offset: 0, totalRequests: 4, totalModels: 2, totalGroups: 2,
    models: [{ provider, model: selected, serviceTier: "priority", pendingRequests: 3, firstUsageAt: old, lastUsageAt: now }] });
  expect(result.estimate).toMatchObject({ provider, model: selected, serviceTier: "priority", limit: 1,
    offset: 1, basis: "current-tariff", estimatedAt: now, estimatedRequests: 1, scannedRequests: 1,
    estimatedCost: 0.0094, hasMore: true });
  expect(read.mock.calls.filter(([sql]) => sql.includes("FROM usageHistory") && sql.includes("timestamp >= ?"))).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
  expect(db.all("SELECT cost, meta FROM usageHistory ORDER BY id")).toEqual(original);

  const unknownResult = await check(await overview.GET(request(`${overviewPath}?${new URLSearchParams({
    provider, model: unknown, limit: "1", offset: "1",
  })}`)), 200);
  expect(unknownResult.pending.models.map(row => row.model)).toEqual([unknown]);
  expect(unknownResult.estimate).toMatchObject({ estimatedCost: null, estimatedRequests: 0, scannedRequests: 1 });
  await check(await pricing.DELETE(request(`${pricingPath}?${modelQuery(requested)}`, "DELETE")), 200);
});

it("preserves verified zero and marks a subscription model's current tariff as API-equivalent", async () => {
  const subscription = "codex";
  const actual = "gpt-pricing-management-fixture";
  const freeModel = "lab/confirmed-zero:free";
  const zero = { input: 0, output: 0 };
  await record("old-free-pending", { model: freeModel, resolvedModel: freeModel, timestamp: old });
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: { [freeModel]: zero }, openai: { [actual]: rates } },
  });
  await record("recent-free", { model: freeModel, resolvedModel: freeModel });
  await record("recent-subscription", { provider: subscription, model: actual, resolvedModel: actual });
  const result = await check(await overview.GET(request(`${overviewPath}?${modelQuery(freeModel)}`)), 200);
  expect(result.models.find(row => row.model === freeModel)).toMatchObject({ cost: 0, costPartial: false, rates: zero });
  expect(result.models.find(row => row.provider === subscription)).toMatchObject({
    pricing: { apiEquivalent: true, kind: "vendor", ref: `openai/${actual}` },
    usageVariants: [{ resolvedModel: actual, applied: { pricing: { apiEquivalent: true } } }],
  });
  expect(result.estimate).toMatchObject({ estimatedCost: 0, estimatedRequests: 1, scannedRequests: 1 });
});

async function recordVariant(id, provider, model, meta) {
  await record(id, { provider, model, resolvedModel: model });
  db.run("UPDATE usageHistory SET meta = ? WHERE requestId = ?", [JSON.stringify(meta), id]);
}

it("uses the current routed tariff while preserving the recorded SQLite costs", async () => {
  const product = "gpt-qa-5";
  const exact = `${product}(high)`;
  const dated = "gpt-qa-5-2026-04-23";
  const astra = "gpt-6.3-astra";
  const longContext = `${astra}[1m]`;
  const freeProduct = "vendor/m:free";
  const freeVariant = `${freeProduct}(high)`;
  const baseRates = { input: 1, output: 2 };
  const astraRates = { input: 4, output: 5 };
  const freeRates = { input: 0, output: 0 };
  const baseOverride = { input: 7, output: 7 };
  const exactOverride = { input: 3, output: 3 };
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: {
      openai: { [product]: baseRates, [dated]: { input: 9, output: 9 }, [astra]: astraRates },
      [provider]: { [freeProduct]: freeRates },
    },
  });
  for (const [id, usageProvider, name, routedModel, resolvedModel] of [
    ["reasoning", "openai", exact, product, dated],
    ["context", "cx", longContext, astra, astra],
    ["free", provider, freeVariant, freeProduct, freeProduct],
  ]) {
    await record(id, {
      provider: usageProvider, model: name, pricingModel: name, routedModel, resolvedModel,
      pricingAt: now, tokens: { prompt_tokens: 100, completion_tokens: 10 },
    });
  }
  const stored = db.all("SELECT cost, meta FROM usageHistory ORDER BY id");
  expect(stored.map(row => row.cost)).toEqual([0.00012, 0.00045, 0]);

  async function checkTariffs(rates, source, ref) {
    const { models } = await check(await overview.GET(request(overviewPath)), 200);
    const byModel = Object.fromEntries(models.map(row => [row.model, row]));
    expect(byModel[exact]).toMatchObject({
      cost: 0.00012, costPartial: false,
      usageVariants: [{
        pricingModel: exact, routedModel: product, resolvedModel: dated, serviceTier: null, requests: 1,
        applied: { rates, pricing: { source, ref } },
        underlying: { rates: baseRates, pricing: { ref: `openai/${product}` } },
      }],
    });
    expect(byModel[longContext]).toMatchObject({
      cost: 0.00045, costPartial: false,
      usageVariants: [{
        pricingModel: longContext, routedModel: astra, applied: {
          rates: astraRates, pricing: { ref: `openai/${astra}`, apiEquivalent: true },
        },
      }],
    });
    expect(byModel[freeVariant]).toMatchObject({
      cost: 0, costPartial: false,
      usageVariants: [{
        pricingModel: freeVariant, routedModel: freeProduct,
        applied: { rates: freeRates, pricing: { ref: `${provider}/${freeProduct}` } },
      }],
    });
    expect(db.all("SELECT cost, meta FROM usageHistory ORDER BY id")).toEqual(stored);
  }

  onTestFinished(async () => {
    for (const model of [product, exact]) {
      const params = new URLSearchParams({ provider: "openai", model });
      await pricing.DELETE(request(`${pricingPath}?${params}`, "DELETE"));
    }
  });
  await checkTariffs(baseRates, "models.dev", `openai/${product}`);
  vi.setSystemTime(new Date(Date.parse(now) + 1000));
  await check(await pricing.PATCH(patchRequest({ openai: { [product]: baseOverride } })), 200);
  await checkTariffs(baseOverride, "user", `openai/${product}`);
  vi.setSystemTime(new Date(Date.parse(now) + 2000));
  await check(await pricing.PATCH(patchRequest({ openai: { [exact]: exactOverride } })), 200);
  await checkTariffs(exactOverride, "user", `openai/${exact}`);
});

it("groups and caches current tariffs separately by validated routed model", async () => {
  const requested = "qa/requested";
  const resolvedModel = "vendor/dated";
  const alternate = "vendor/alt";
  const first = "vendor/primary(8192)";
  const firstRates = { input: 1, output: 2 };
  const alternateRates = { input: 8, output: 9 };
  const tier = "priority";
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: {
      [first]: { ...rates, serviceTiers: { [tier]: firstRates } },
      [alternate]: { ...rates, serviceTiers: { [tier]: alternateRates } },
      [resolvedModel]: { ...rates, serviceTiers: { [tier]: rates } },
    } },
  });
  for (const [id, routedModel] of [
    ["primary", first], ["same-primary", first], ["alternate", alternate],
    ["absent", undefined], ["null", null], ["unsafe", privateValue],
    ["unsafe-object", { secret: privateValue }], ["unsafe-bool", true], ["usage-key", "usage:fixture"], ["unsafe-path", "C:/private/catalog.json(8192)"],
  ]) {
    await recordVariant(id, provider, requested, { pricingModel: requested, routedModel, resolvedModel, serviceTier: tier });
  }
  await recordVariant("legacy", provider, requested, { routedModel: alternate, resolvedModel, serviceTier: tier });

  const { models } = await check(await overview.GET(request(overviewPath)), 200);
  const variants = models.find(row => row.model === requested)?.usageVariants;
  expect(variants).toHaveLength(4);
  expect(variants).toEqual(expect.arrayContaining([
    expect.objectContaining({ pricingModel: requested, routedModel: first, resolvedModel, serviceTier: tier,
      requests: 2, applied: expect.objectContaining({ rates: firstRates }) }),
    expect.objectContaining({ pricingModel: requested, routedModel: alternate, resolvedModel, serviceTier: tier,
      requests: 1, applied: expect.objectContaining({ rates: alternateRates }) }),
    expect.objectContaining({ pricingModel: requested, routedModel: null, resolvedModel, serviceTier: tier,
      requests: 7, applied: expect.objectContaining({ rates: null }) }),
    expect.objectContaining({ pricingModel: resolvedModel, routedModel: null, resolvedModel, serviceTier: tier,
      requests: 1, applied: expect.objectContaining({ rates }) }),
  ]));
});

it("allows exact reasoning and context identifiers in PATCH without accepting unsafe keys", async () => {
  const valid = ["lab/product(high)", "lab/product(8192)", "lab/product[1m]"];
  const body = { [provider]: Object.fromEntries(valid.map(name => [name, rates])) };
  onTestFinished(async () => {
    for (const name of valid) await pricing.DELETE(request(`${pricingPath}?${modelQuery(name)}`, "DELETE"));
  });
  expect(await check(await pricing.PATCH(patchRequest(body)), 200)).toMatchObject(body);
  const write = vi.spyOn(db, "run");
  for (const name of [
    "lab/__proto__(high)", "lab/constructor[1m]", "lab/..(8192)", "lab/[1m]", "lab/m(unknown)",
    "lab/m[bad]", "lab/m(high)\n", "lab/m(hi gh)", "lab/m(high)/escape",
    "sk-fixture-secret(high)", "C:/private/catalog.json(8192)", "~/private/catalog.json[1m]",
    "lab/sk-fixture-secret", "lab/ghp_fixture", "lab/github_pat_fixture", "lab/xoxb-fixture",
    "lab/eyJfixture.signature", "lab/m@sk-fixture-secret", "lab/usage:fixture",
    "lab/name@example.test", "lab/name@example.test:free", "https://example.test/model",
    "/private/catalog.json", "@cf/C:/private/catalog.json", "@cf/~/private/catalog.json", "@other/lab/model",
  ]) {
    await check(await pricing.PATCH(patchRequest({ [provider]: { [name]: rates } })), 400);
    await check(await pricing.DELETE(request(`${pricingPath}?${modelQuery(name)}`, "DELETE")), 400);
  }
  expect(write).not.toHaveBeenCalled();
  expect(await check(await pricing.GET(request(pricingPath)), 200)).toMatchObject(body);
  write.mockRestore();
  const remaining = await check(await pricing.DELETE(request(`${pricingPath}?${modelQuery(valid[1])}`, "DELETE")), 200);
  expect(remaining[provider][valid[1]]).toBeUndefined();
  expect(remaining[provider][valid[0]]).toEqual(rates);
});

it("accepts the model IDs shipped in the package as exact pricing identifiers", async () => {
  const { modelId } = await import("@/app/api/pricing/management.js");
  const ids = registry.flatMap(provider => (provider.models ?? []).map(({ id }) => id));
  expect(ids.filter(id => modelId(id) !== id)).toEqual([]);
});

it("writes, lists and resets exact Cloudflare and custom model IDs", async () => {
  const cloudflare = "cloudflare-ai";
  const cloudflareIds = PROVIDER_MODELS[cloudflare].map(({ id }) => id).filter(id => id.startsWith("@cf/"));
  expect(cloudflareIds).toHaveLength(23);
  const entries = {
    [cloudflare]: cloudflareIds,
    [provider]: ["claude-qa@20261111", "lab/m@preset", "lab/task-1"],
  };
  const reset = (provider, model) => pricing.DELETE(request(
    `${pricingPath}?${new URLSearchParams({ provider, model })}`, "DELETE",
  ));
  onTestFinished(async () => {
    for (const [provider, ids] of Object.entries(entries)) {
      for (const model of ids) await reset(provider, model);
    }
  });
  const body = Object.fromEntries(Object.entries(entries).map(([provider, ids]) =>
    [provider, Object.fromEntries(ids.map(id => [id, rates]))]));
  expect(await check(await pricing.PATCH(patchRequest(body)), 200)).toMatchObject(body);
  expect(await check(await pricing.GET(request(pricingPath)), 200)).toMatchObject(body);

  for (const [provider, ids] of Object.entries(entries)) {
    const { models } = await check(await overview.GET(request(overviewPath)), 200);
    for (const model of ids) {
      expect(models.find(row => row.provider === provider && row.model === model)).toMatchObject({
        requests: 0, rates, pricing: { source: "user", ref: `${provider}/${model}` },
      });
      const result = await check(await reset(provider, model), 200);
      expect(result[provider]?.[model]).not.toEqual(rates);
    }
  }
});

it("keeps safe routed IDs and redacts credential components in usage variants", async () => {
  const requested = "qa/routed-id";
  const routed = ["@cf/cloudflare/clef", "claude-qa@20261111", "lab/m@preset", "lab/task-1"];
  for (const id of [...routed, "lab/sk-fixture-secret", "lab/usage:fixture", "lab/name@example.test"]) {
    await recordVariant(id, provider, requested, { pricingModel: requested, routedModel: id });
  }
  const { models } = await check(await overview.GET(request(overviewPath)), 200);
  const variants = models.find(row => row.model === requested).usageVariants;
  expect(variants.map(row => row.routedModel)).toEqual(expect.arrayContaining([...routed, null]));
  expect(variants).toHaveLength(routed.length + 1);
  expect(variants.find(row => row.routedModel === null).requests).toBe(3);
});

it("uses routed products for variant prices and groups products sharing a response separately", async () => {
  const requested = "qa/requested";
  const freeProduct = "vendor/m:free";
  const paidProduct = "vendor/m";
  const teeProduct = "vendor/m:tee";
  const baseModel = "gpt-qa-5";
  const datedModel = "gpt-qa-5-2026-04-23";
  const zero = { input: 0, output: 0 };
  const paid = { input: 5, output: 5 };
  const priority = { input: 8, output: 9 };
  const custom = { input: 7, output: 7 };

  await recordVariant("free-product", provider, freeProduct, {
    pricingModel: freeProduct, resolvedModel: paidProduct, costStatus: "free",
  });
  for (const id of ["shared-free", "shared-free-again"]) {
    await recordVariant(id, provider, requested, { pricingModel: freeProduct, resolvedModel: paidProduct, serviceTier: "priority" });
  }
  await recordVariant("shared-tee", provider, requested, {
    pricingModel: teeProduct, resolvedModel: paidProduct, serviceTier: "priority",
  });
  await recordVariant("shared-free-default", provider, requested, { pricingModel: freeProduct, resolvedModel: paidProduct });
  await recordVariant("custom-product", "openai", baseModel, { pricingModel: baseModel, resolvedModel: datedModel });
  await recordVariant("dated-product", "openai", datedModel, { pricingModel: datedModel, resolvedModel: baseModel });

  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: {
      [provider]: {
        [freeProduct]: { ...zero, serviceTiers: { priority: zero } },
        [paidProduct]: paid,
        [teeProduct]: { ...paid, serviceTiers: { priority } },
      },
      openai: { [baseModel]: { input: 1, output: 2 }, [datedModel]: paid },
    },
  });
  await check(await pricing.PATCH(patchRequest({ openai: { [baseModel]: custom } })), 200);
  onTestFinished(async () => {
    const query = new URLSearchParams({ provider: "openai", model: baseModel });
    await check(await pricing.DELETE(request(`${pricingPath}?${query}`, "DELETE")), 200);
  });
  const stored = db.all("SELECT cost, meta FROM usageHistory ORDER BY id");
  const write = vi.spyOn(db, "run");
  const result = await check(await overview.GET(request(overviewPath)), 200);
  const byModel = Object.fromEntries(result.models.map(row => [row.model, row]));
  expect(byModel[freeProduct]).toMatchObject({
    cost: 0, costPartial: false,
    usageVariants: [{ pricingModel: freeProduct, resolvedModel: paidProduct, applied: { rates: zero } }],
  });
  expect(byModel[requested].usageVariants).toHaveLength(3);
  expect(byModel[requested].usageVariants).toEqual(expect.arrayContaining([
    expect.objectContaining({ pricingModel: freeProduct, resolvedModel: paidProduct, serviceTier: "priority",
      requests: 2, applied: expect.objectContaining({ rates: zero }) }),
    expect.objectContaining({ pricingModel: freeProduct, resolvedModel: paidProduct, serviceTier: null, requests: 1 }),
    expect.objectContaining({ pricingModel: teeProduct, resolvedModel: paidProduct, serviceTier: "priority",
      requests: 1, applied: expect.objectContaining({ rates: priority }) }),
  ]));
  expect(byModel[baseModel].usageVariants).toMatchObject([{
    pricingModel: baseModel, resolvedModel: datedModel, applied: { rates: custom, pricing: { source: "user" } },
    underlying: { rates: { input: 1, output: 2 } },
  }]);
  expect(byModel[datedModel].usageVariants).toMatchObject([{
    pricingModel: datedModel, resolvedModel: baseModel, applied: { rates: paid, pricing: { source: "models.dev" } },
  }]);
  expect(write).not.toHaveBeenCalled();
  expect(db.all("SELECT cost, meta FROM usageHistory ORDER BY id")).toEqual(stored);
});

it("rejects invalid explicit identities without replacing them with a legacy or default price", async () => {
  const requested = "qa/requested";
  const responseModel = "vendor/m";
  for (const [id, pricingModel] of [
    ["null", null], ["path", "/private/catalog.json"], ["credential", "sk-fixture-secret"],
    ["drive", "C:/private/catalog.json"], ["home", "~/private/catalog.json"],
    ["object", { credential: privateValue }], ["empty", ""],
  ]) {
    await recordVariant(id, provider, requested, { pricingModel, resolvedModel: responseModel });
  }
  await recordVariant("invalid-response", provider, requested, {
    pricingModel: requested, resolvedModel: privateValue, internal: privateValue,
  });
  await recordVariant("invalid-tier", provider, requested, {
    pricingModel: requested, resolvedModel: privateValue, serviceTier: privateValue,
  });
  await recordVariant("legacy-resolved", provider, requested, { resolvedModel: responseModel });
  await recordVariant("legacy-null", provider, requested, { resolvedModel: null });
  await recordVariant("legacy-missing", provider, requested, {});
  await recordVariant("legacy-invalid-response", provider, requested, { resolvedModel: privateValue });
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: { [requested]: rates, [responseModel]: { input: 5, output: 5 } } },
  });

  const { models } = await check(await overview.GET(request(overviewPath)), 200);
  expect(models[0].usageVariants).toHaveLength(5);
  expect(models[0]).toMatchObject({ model: requested, requests: 13, rates, usageVariants: expect.arrayContaining([
    expect.objectContaining({ pricingModel: null, resolvedModel: responseModel, requests: 7, applied: null, underlying: null }),
    expect.objectContaining({ pricingModel: requested, resolvedModel: null, serviceTier: null,
      invalidServiceTier: false, requests: 1, applied: expect.objectContaining({ rates }) }),
    expect.objectContaining({ pricingModel: requested, resolvedModel: null, serviceTier: null,
      invalidServiceTier: true, requests: 1, applied: null, underlying: null }),
    expect.objectContaining({ pricingModel: responseModel, resolvedModel: responseModel,
      requests: 1, applied: expect.objectContaining({ rates: { input: 5, output: 5 } }) }),
    expect.objectContaining({ pricingModel: null, resolvedModel: null, requests: 3, applied: null, underlying: null }),
  ]) });
});

it("reports partial stored costs from the existing variants read and preserves legacy model identity", async () => {
  const freeMixed = "lab/free-mixed";
  const paidMixed = "lab/paid-mixed";
  const shortHistory = "lab/short-history";
  const missingHistory = "lab/missing-history";
  const unused = "lab/unused-override";
  const zero = { input: 0, output: 0 };
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: { [freeMixed]: zero, [paidMixed]: rates, [shortHistory]: zero } },
  });
  await check(await pricing.PATCH(patchRequest({ [provider]: { [unused]: rates } })), 200);

  const unknown = "lab/no-tariff";
  await record("free-known", { model: freeMixed, resolvedModel: freeMixed });
  await record("free-unknown", { model: freeMixed, resolvedModel: unknown, serviceTier: "priority" });
  await record("paid-known", { model: paidMixed, resolvedModel: paidMixed });
  await record("paid-unknown", { model: paidMixed, resolvedModel: unknown });
  await record("retained-free", { model: shortHistory, resolvedModel: shortHistory });
  await record("deleted-free", { model: shortHistory, resolvedModel: shortHistory });
  await record("deleted-unknown", { model: missingHistory, resolvedModel: unknown });
  db.run("DELETE FROM usageHistory WHERE requestId IN (?, ?)", ["deleted-free", "deleted-unknown"]);
  db.run("UPDATE usageHistory SET meta = '{}' WHERE requestId IN (?, ?)", ["paid-known", "paid-unknown"]);
  const read = vi.spyOn(db, "all");
  const write = vi.spyOn(db, "run");

  const result = await check(await overview.GET(request(overviewPath)), 200);
  const rows = Object.fromEntries(result.models.map(row => [row.model, row]));
  expect(rows[freeMixed]).toMatchObject({ requests: 2, cost: 0, costPartial: true });
  expect(rows[paidMixed]).toMatchObject({ requests: 2, cost: 0.0026, costPartial: true,
    usageVariants: [{ resolvedModel: null, serviceTier: null, requests: 2, applied: null, underlying: null }],
  });
  expect(rows[shortHistory]).toMatchObject({ requests: 2, cost: 0, costPartial: true,
    usageVariants: [{ requests: 1 }],
  });
  expect(rows[missingHistory]).toMatchObject({ requests: 1, cost: null, costPartial: true, usageVariants: [] });
  expect(rows[unused]).toMatchObject({ requests: 0, cost: 0, costPartial: false, rates, usageVariants: [] });
  expect(read.mock.calls.filter(([sql]) => sql.includes("FROM usageHistory") && sql.includes("timestamp >= ?"))).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
  await check(await pricing.DELETE(request(`${pricingPath}?${modelQuery(unused)}`, "DELETE")), 200);
});

it("returns the bundled snapshot day in the catalog and applied tariff", async () => {
  const { createCatalogPricingReader } = await import("open-sse/providers/catalogPricingReader.js");
  const info = createCatalogPricingReader().getPricingCatalogInfo();
  mock.catalogInfo.mockReturnValue(info);
  const day = info.snapshot.syncedAt;
  expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  const timestamp = new Date(Date.parse(day) + 12 * 3600000).toISOString();
  vi.setSystemTime(new Date(timestamp));
  const model = "gpt-5.5-pro";
  await record("bundled-price", { provider: "openai", model, resolvedModel: model, timestamp });

  const report = await check(await overview.GET(request(overviewPath)), 200);
  expect(report.catalog.snapshot.syncedAt).toBe(day);
  expect(report.models).toEqual([expect.objectContaining({ model, pricing: expect.objectContaining({
    source: "snapshot", syncedAt: day, version: day,
  }) })]);
});

it.each([
  ["2028-02-29", "2028-02-29", null],
  ["2026-12-30T00:15:00.125+03:00", "2026-12-30T00:15:00.125+03:00", "2026-12-30T00:15:00.125+03:00"],
  ["2026-02-29", null, null],
  ["2026-04-31T23:59:00-05:00", null, null],
  ["2026-12-30/catalog.json", null, null],
  ["junk", null, null],
])("restricts date-only values and validates calendar days for %j", async (value, snapshot, full) => {
  const { publicTariff } = await import("@/app/api/pricing/management.js");
  const info = { syncedAt: value, providers: 1 };
  mock.catalogInfo.mockReturnValue({ snapshot: info, live: info, litellm: info });
  mock.getSyncState.mockReturnValue({ sources: { litellm: { lastSyncedAt: value } } });

  const report = await check(await overview.GET(request(overviewPath)), 200);
  expect(report.catalog).toMatchObject({
    snapshot: { syncedAt: snapshot }, live: { syncedAt: full }, litellm: { syncedAt: full },
    sources: { litellm: { lastSyncedAt: full } },
  });
  for (const [source, expected] of [["snapshot", snapshot], ["models.dev", full]]) {
    const tariff = publicTariff({ rates, pricing: {
      source, syncedAt: value, version: value, updatedAt: value, validFrom: value, validTo: value,
    } }, provider);
    expect(tariff.pricing).toMatchObject({
      syncedAt: expected, version: expected, updatedAt: full, validFrom: full, validTo: full,
    });
  }
});

it("allowlists source details, warnings, conflicts and capability metadata for both GETs", async () => {
  mock.getSyncState.mockReturnValue({
    running: false, scheduled: true, lastSync: Date.parse(now), lastError: privateValue,
    lastResult: { status: "partial", etag: "fixture-etag", sources: { litellm: { status: "error", error: privateValue } } },
    sources: { litellm: { status: "degraded", lastCheckedAt: now, lastVerifiedAt: since, lastSyncedAt: since,
      lastChangedAt: since, lastError: "validation", warning: "not-verified-24h", retryAt: now,
      coverageLoss: { missing: 1, incomplete: 2, bulk: true, key: privateValue }, etag: "fixture-etag" } },
    conflicts: { count: 1, details: [{ provider, model, fields: ["input", "tiers", privateValue],
      values: { input: { litellm: 0, "models.dev": 2, key: privateValue } }, key: privateValue }] },
    url: privateValue, file: privateValue, etag: "fixture-etag",
  });
  mock.catalogInfo.mockReturnValue({ live: { syncedAt: now, providers: 2, path: privateValue, etag: "fixture-etag" } });
  writeFileSync(catalogFile, JSON.stringify({
    syncedAt: now, models: { [privateValue]: {} }, providers: { [provider]: {} }, etag: "fixture-etag",
  }));

  const sync = await check(await catalogSync.GET(request(syncPath)), 200);
  const report = await check(await overview.GET(request(overviewPath)), 200);
  expect(report.estimate).toBeNull();
  expect(report.catalog.live).toEqual({ syncedAt: now, providers: 2 });
  expect(sync.catalog).toMatchObject({ syncedAt: now, models: 1, providers: 1, bytes: expect.any(Number) });
  for (const body of [sync, report.catalog]) {
    expect(body).toMatchObject({ lastError: "error", lastResult: { status: "partial" },
      sources: { litellm: { warning: "not-verified-24h", lastCheckedAt: now, lastChangedAt: since,
        coverageLoss: { missing: 1, incomplete: 2, bulk: true } } },
      conflicts: { count: 1, details: [{ provider, model, fields: ["input", "tiers"],
        values: { input: { litellm: 0, "models.dev": 2 } } }] } });
    expect(body).not.toHaveProperty("file");
    expect(body).not.toHaveProperty("etag");
    expect(body).not.toHaveProperty("url");
  }
});

it.each([["updated", 200, true], ["unchanged", 200, true], ["partial", 503, false], [null, 503, false]])(
  "returns refresh state %j safely with the corresponding audit outcome", async (status, http, success) => {
    mock.syncModelCatalog.mockResolvedValue(status ? {
      status, pricedModels: 12, etag: "fixture-etag",
      sources: { litellm: status === "partial" ? { status: "error", error: privateValue, team: "fixture-team" }
        : { status, team: "fixture-team" } },
    } : null);
    const response = await check(await catalogSync.POST(request(syncPath, "POST")), http);
    expect(response).toMatchObject({ success, result: status ? { status, pricedModels: 12 } : null });
    expect(mock.beginAudit).toHaveBeenCalledBefore(mock.syncModelCatalog);
    expect(mock.finishAudit).toHaveBeenCalledWith(expect.anything(), expect.anything(), success ? "success" : "failure");
  },
);

it("uses fixed errors for repository, sync state and refresh failures", async () => {
  const error = new Error(privateValue);
  mock.getSyncState.mockImplementation(() => { throw error; });
  mock.syncModelCatalog.mockRejectedValue(error);
  const read = vi.spyOn(db, "all").mockImplementationOnce(() => { throw error; });
  await check(await overview.GET(request(overviewPath)), 500);
  expect(read).toHaveBeenCalled();
  await check(await catalogSync.GET(request(syncPath)), 500);
  await check(await catalogSync.POST(request(syncPath, "POST")), 500);
});

it("counts the four spaced suffix requests once alongside compact daily keys", async () => {
  const paid = "gpt-e2e(high)";
  const zero = "lab/e2e:free(high)";
  const pending = "lab/none:free(high)";
  await tariffHistory.saveTariffSnapshot({
    source: "models.dev", checkedAt: now, syncedAt: now,
    providers: { [provider]: { "gpt-e2e": { input: 1, output: 2 }, "lab/e2e:free": { input: 0, output: 0 } } },
  });
  const add = (id, name, product) => {
    const routedModel = product.split("(")[0];
    return record(id, {
      model: name, pricingModel: product, routedModel, resolvedModel: routedModel,
      tokens: { prompt_tokens: 100, completion_tokens: 10 },
    });
  };
  for (const product of [paid, zero, pending]) {
    await add(product + "-1", product, product);
    await add(product + "-2", product, product);
  }
  await add("extra1", "gpt-e2e (high)", paid);
  await add("extra2", "gpt-e2e(high) ", paid);
  await add("extra3", "lab/e2e:free (high)", zero);
  await add("extra4", "lab/none:free (high)", pending);
  const history = () => db.all("SELECT model, cost, meta FROM usageHistory ORDER BY id");
  const original = history();
  expect(original.slice(-4).map(r => [r.cost, JSON.parse(r.meta).costStatus])).toEqual([
    [0.00012, "priced"], [0.00012, "priced"], [0, "free"], [0, "pending"],
  ]);
  const result = await check(await overview.GET(request(overviewPath + "?" + modelQuery(pending))), 200);
  const used = result.models.filter(r => r.requests);
  expect(used).toHaveLength(3);
  for (const [product, requests, cost, input] of [[paid, 4, 0.00048, 1], [zero, 3, 0, 0], [pending, 3, null, null]]) {
    const row = used.find(r => r.model === product);
    expect(row).toMatchObject({ requests, promptTokens: requests * 100, completionTokens: requests * 10,
      cost, costPartial: false, usageVariants: [{ pricingModel: product, requests }] });
    expect(row.usageVariants[0].applied?.rates?.input ?? null).toBe(input);
  }
  expect(result.pending).toMatchObject({ totalModels: 1, totalRequests: 3, models: [{ model: pending }] });
  expect(result.estimate).toMatchObject({ model: pending, scannedRequests: 3, estimatedCost: null });
  expect(history()).toEqual(original);
});

it("uses the exact override for spaced-only traffic and preserves partial coverage and distinct tiers", async () => {
  const product = "qa-only(8192)";
  const price = { input: 7, output: 7 };
  onTestFinished(() => pricing.DELETE(request(pricingPath + "?" + modelQuery(product), "DELETE")));
  await check(await pricing.PATCH(patchRequest({ [provider]: { [product]: price } })), 200);
  for (const [id, name, serviceTier] of [
    ["spaced", "qa-only  (8192) ", null], ["priority", "qa-only (8192)", "priority"],
  ]) {
    await record(id, { model: name, pricingModel: product, routedModel: "qa-only", serviceTier,
      tokens: { prompt_tokens: 100, completion_tokens: 10 } });
  }
  await record("other", { provider: "openai", model: "qa-only (8192)", pricingModel: product });
  for (const name of ["qa only (8192)", "qa-only (bad)", "qa-only ( 8192)", "qa-only\n(8192)",
    "qa-only ", "sk-fixture-secret (high)", "/private/catalog.json (high)", "__proto__ (high)"]) {
    await record("bad-" + name, { model: name, pricingModel: product });
  }
  const { models } = await check(await overview.GET(request(overviewPath)), 200);
  const used = models.filter(row => row.requests);
  expect(used).toHaveLength(2);
  const row = used.find(row => row.provider === provider);
  expect(row).toMatchObject({ model: product, requests: 2, rates: price, cost: 0.00077, costPartial: true });
  expect(row.usageVariants).toHaveLength(2);
  expect(row.usageVariants.find(v => !v.serviceTier)).toMatchObject({ requests: 1, applied: { rates: price } });
  expect(row.usageVariants.find(v => v.serviceTier === "priority").applied?.rates ?? null).toBeNull();
  expect(used.find(r => r.provider === "openai")).toMatchObject({ model: product, requests: 1, cost: null });
});

it("rejects address substrings with provider suffixes and hides them in overview variants", async () => {
  const address = ["fixture", "example.invalid"].join("@");
  const statuses = [];
  for (const [i, suffix] of ["", "-prod", "_dev", "-2026-11-11"].entries()) {
    const name = address + suffix;
    const response = await pricing.PATCH(patchRequest({ [provider]: { [name]: rates } }));
    statuses.push(response.status);
    await recordVariant("address-" + i, provider, model, { pricingModel: model, resolvedModel: name, routedModel: name });
  }
  const response = await overview.GET(request(overviewPath));
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(JSON.stringify(body).includes(address)).toBe(false);
  expect(body.models.find(row => row.model === model)?.requests).toBe(4);
  expect(statuses).toEqual([400, 400, 400, 400]);
});
