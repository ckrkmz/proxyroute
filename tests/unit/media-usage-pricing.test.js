import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const upstream = vi.fn();
vi.mock("@/sse/services/auth.js", () => ({
  getProviderCredentials: async (_provider, excluded) => ({
    connectionId: excluded.size ? "fixture-b" : "fixture-a",
    connectionName: "Fixture",
    accessToken: "fixture-provider-token",
  }),
  extractApiKey: () => null,
  isValidApiKey: () => true,
  clearAccountError: async () => {},
  markAccountUnavailable: async (_id, status) => ({ shouldFallback: status === 429 }),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: async () => {},
}));
vi.mock("@/lib/usageDb.js", async original => {
  const exports = await original();
  return { ...exports, captureUsageTariff: vi.fn(exports.captureUsageTariff) };
});

const dir = mkdtempSync(join(tmpdir(), "media-usage-pricing-"));
const start = Date.parse("2026-12-30T10:00:00.000Z");
const iso = ms => new Date(start + ms).toISOString();
const embeddings = { path: "/v1/embeddings", provider: "openai", output: 0 };
const decisions = { path: "/v1/systemone", provider: "nace", output: 10 };
const images = { path: "/v1/images/generations", provider: "codex", output: 10 };
const nacereply = usage => Response.json({ answers: {}, ...(usage !== undefined && { usage }) });
const event = (type, data) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
const imageResult = { type: "image_generation_call", result: "aW1hZ2U=" };
const imageComplete = () => event("response.completed", {
  response: { usage: { input_tokens: 100, output_tokens: 10 }, output: [imageResult] },
});
const imageReply = body => new Response(body, { headers: { "content-type": "text/event-stream" } });
const reply = fixture => {
  if (fixture === embeddings) return Response.json({ data: [], usage: { prompt_tokens: 100, total_tokens: 100 } });
  if (fixture === decisions) return nacereply({ input_tokens: 100, output_tokens: 10 });
  return imageReply(imageComplete());
};
const rate = (provider, model, value) => value === null ? repo.resetPricing(provider, model)
  : repo.updatePricing({ [provider]: { [model]: { input: value, output: value } } });
const costFor = (fixture, tariff) => (tariff ?? 0) * (100 + fixture.output) / 1e6;
const costStatus = tariff => tariff === null ? "pending" : tariff === 0 ? "free" : "priced";
let db, repo, posts, captureUsageTariff, reconcilePendingUsage, saveTariffSnapshot, parseUsageRange, usageExport;

beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dir);
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  repo = await import("@/lib/db/index.js");
  ({ captureUsageTariff } = await import("@/lib/usageDb.js"));
  ({ saveTariffSnapshot } = await import("@/lib/db/repos/tariffHistoryRepo.js"));
  ({ reconcilePendingUsage } = await import("@/lib/db/repos/usageRepo.js"));
  ({ parseUsageRange } = await import("@/lib/usage/range.js"));
  ({ usageExport } = await import("@/lib/usage/export.js"));
  await repo.updateSettings({ requireApiKey: false });
  posts = {
    [embeddings.path]: (await import("@/app/api/v1/embeddings/route.js")).POST,
    [decisions.path]: (await import("@/app/api/v1/systemone/route.js")).POST,
    [images.path]: (await import("@/app/api/v1/images/generations/route.js")).POST,
  };
}, 30000);

beforeEach(() => {
  upstream.mockReset().mockImplementation(() => { throw new Error("Unexpected upstream request"); });
  captureUsageTariff.mockClear();
  vi.stubGlobal("fetch", upstream);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  db.exec("DELETE FROM usageHistory; DELETE FROM usageDaily; DELETE FROM _meta WHERE key = 'totalRequestsLifetime'");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});
afterAll(() => {
  db?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function post(fixture, model, options = {}) {
  return posts[fixture.path](new Request("http://localhost" + fixture.path, {
    method: "POST",
    headers: options.stream ? { accept: "text/event-stream" } : undefined,
    body: JSON.stringify({
      model: options.combo ? model : fixture.provider + "/" + model,
      input: "fixture", prompt: "fixture", state: {}, questions: {}, ...options.body,
    }),
  }));
}

function saved(response) {
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toBeTruthy();
  const rows = db.all("SELECT * FROM usageHistory WHERE requestId = ?", [requestId]);
  expect(rows).toHaveLength(1);
  return { ...rows[0], meta: JSON.parse(rows[0].meta), tokens: JSON.parse(rows[0].tokens) };
}

async function assertTotals(requests, cost, pendingCosts = 0) {
  expect(db.get("SELECT count(*) AS n FROM usageHistory").n).toBe(requests);
  expect(db.get("SELECT value FROM _meta WHERE key='totalRequestsLifetime'").value).toBe(String(requests));
  const days = db.all("SELECT data FROM usageDaily");
  expect(days).toHaveLength(1);
  const day = JSON.parse(days[0].data);
  expect(day).toMatchObject({ requests, pendingCosts });
  expect(day.cost).toBeCloseTo(cost, 12);
  const reports = await repo.getUsageReports();
  const range = parseUsageRange(new URLSearchParams("period=all"));
  const { totals } = reports.analytics(range);
  expect(totals.requests).toBe(requests);
  expect(totals.estimatedCost).toBeCloseTo(cost, 12);
  expect(day.promptTokens).toBe(totals.inputTokens);
  expect(day.completionTokens).toBe(totals.outputTokens);
  const exported = await usageExport(reports, range, "json").json();
  expect(exported).toHaveLength(requests);
  expect(exported.reduce((sum, row) => sum + (row.cost ?? 0), 0)).toBeCloseTo(cost, 12);
  return exported;
}

const transitions = [[0, 4], [2, 6], [null, 4], [3, null], [0, 0]];
for (const fixture of [embeddings, decisions, images]) {
  it.each(transitions)(`${fixture.path} freezes %s → %s and gives the next request the new tariff`, async (before, after) => {
    const { provider, output } = fixture;
    const model = `r17-transition-${before}-${after}-media`;
    if (before !== null) await rate(provider, model, before);
    upstream.mockImplementationOnce(async () => {
      await rate(provider, model, after);
      return reply(fixture);
    }).mockImplementationOnce(() => reply(fixture));
    const first = await post(fixture, model);
    expect(first.status).toBe(200);
    await first.text();
    for (let pass = 0; pass < 2; pass++) {
      expect(await reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
    }
    const next = await post(fixture, model);
    expect(next.status).toBe(200);
    await next.text();
    for (const [response, tariff] of [[first, before], [next, after]]) {
      const row = saved(response);
      expect(row).toMatchObject({ provider, model, promptTokens: 100, completionTokens: output,
        meta: { pricingAt: iso(0), pricingModel: model, tariffBasis: "request-v1",
          costStatus: costStatus(tariff), usageKind: "reported", usageReported: true } });
      if (provider === "codex") expect(row.meta.pricing.apiEquivalent).toBe(true);
      expect(row.cost).toBeCloseTo(costFor(fixture, tariff), 12);
    }
    const exported = await assertTotals(2, costFor(fixture, before) + costFor(fixture, after),
      Number(before === null) + Number(after === null));
    for (const [response, tariff] of [[first, before], [next, after]]) {
      expect(exported.find(row => row.requestId === response.headers.get("x-request-id"))).toMatchObject({
        inputTokens: 100, outputTokens: output, costStatus: costStatus(tariff),
      });
    }
  });
}

it.each([
  ["omitted output", { input_tokens: 100 }, "partial", { prompt_tokens: 100 }, null, 0],
  ["reported zero output", { input_tokens: 100, output_tokens: 0 }, "reported", { prompt_tokens: 100, completion_tokens: 0, total_tokens: 100 }, 0, 0.0004],
  ["reported all zero", { input_tokens: 0, output_tokens: 0 }, "reported", { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }, 0, 0],
  ["missing usage", undefined, "missing", {}, null, 0],
  ["invalid output", { input_tokens: 100, output_tokens: "0" }, "unknown", {}, null, 0],
  ["invalid total", { input_tokens: 100, output_tokens: 0, total_tokens: 99 }, "unknown", {}, null, 0],
  ["estimated output", { input_tokens: 100, output_tokens: 0, estimated: true }, "estimated",
    { prompt_tokens: 100, completion_tokens: 0 }, null, 0],
])("System One distinguishes %s while preserving the response", async (label, usage, kind, tokens, outputTokens, cost) => {
  const model = "r17-measure-" + label.replaceAll(" ", "-");
  await rate("nace", model, 4);
  upstream.mockImplementationOnce(() => nacereply(usage));
  const response = await post(decisions, model);
  expect(await response.json()).toEqual({ answers: {}, ...(usage !== undefined && { usage }) });
  const row = saved(response);
  expect(row.tokens).toEqual(tokens);
  expect(row.meta).toMatchObject({ usageKind: kind, usageReported: kind === "reported" || kind === "partial" });
  if (label === "reported all zero") expect(row.meta.costStatus).toBe("zero");
  expect(row.cost).toBeCloseTo(cost, 12);
  const [exported] = await assertTotals(1, cost);
  expect(exported.outputTokens).toBe(outputTokens);
});

it("reconciles only a later explicit tariff once across history and daily totals", async () => {
  const model = "r17-explicit-media";
  upstream.mockImplementationOnce(() => reply(embeddings));
  const first = await post(embeddings, model);
  await first.text();
  expect(saved(first).meta.costStatus).toBe("pending");
  vi.setSystemTime(start + 500);
  await saveTariffSnapshot({
    source: "litellm", checkedAt: iso(500), syncedAt: iso(500), effectiveFrom: iso(-500),
    providers: { openai: { [model]: { input: 4, output: 4 } } },
  });
  expect(await reconcilePendingUsage()).toMatchObject({ reconciled: 1 });
  expect(await reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  expect(saved(first)).toMatchObject({ cost: 0.0004, meta: { costStatus: "priced", pricing: { source: "litellm" } } });
  await assertTotals(1, 0.0004);
});

it("allows the request after capture fails and prevents a late charge", async () => {
  const model = "r17-read-failed-media";
  captureUsageTariff.mockRejectedValueOnce(new Error("Fixture tariff read failure"));
  upstream.mockImplementationOnce(async () => {
    await rate("openai", model, 6);
    return reply(embeddings);
  });
  const response = await post(embeddings, model);
  expect(response.status).toBe(200);
  await response.text();
  expect(saved(response)).toMatchObject({ cost: 0, meta: { usageKind: "reported", costStatus: "pending", tariffBasis: "request-v1" } });
  expect(await reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
  await assertTotals(1, 0, 1);
});

it.each([null, 2])("an account retry reuses the original tariff %s", async initial => {
  const model = "r17-account-retry-" + initial;
  if (initial !== null) await rate("nace", model, initial);
  upstream.mockImplementationOnce(async () => {
    await rate("nace", model, 6);
    return Response.json({ error: { message: "Try another account" } }, { status: 429 });
  }).mockImplementationOnce(() => reply(decisions));
  const response = await post(decisions, model);
  expect(response.status).toBe(200);
  await response.text();
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(captureUsageTariff).toHaveBeenCalledTimes(1);
  expect(saved(response)).toMatchObject({ connectionId: "fixture-b", cost: costFor(decisions, initial),
    meta: { costStatus: costStatus(initial), attempts: 2, fallbacks: 1 } });
  await assertTotals(1, costFor(decisions, initial), Number(initial === null));
});

it("uses the custom System One upstream selector tariff when the local name has no tariff", async () => {
  const model = "r17-local-selector";
  const upstreamModelId = "r17-upstream-selector";
  await repo.addCustomModel({ providerAlias: "nace", id: model, type: "systemone", upstreamModelId });
  await rate("nace", upstreamModelId, 2);
  upstream.mockImplementationOnce(async (_url, options) => {
    expect(JSON.parse(options.body).model).toBe(upstreamModelId);
    await rate("nace", upstreamModelId, 6);
    return reply(decisions);
  });
  const response = await post(decisions, model, { body: { upstreamModelId: "untrusted" } });
  expect(response.status).toBe(200);
  await response.text();
  expect(saved(response)).toMatchObject({ model, cost: 0.00022,
    meta: { pricingModel: model, routedModel: upstreamModelId, pricing: { ref: "nace/" + upstreamModelId } } });
  await assertTotals(1, 0.00022);
});

it("captures the new product when an image combo switches models", async () => {
  const first = "r17-combo-first-image";
  const fallback = "r17-combo-next-image";
  const combo = "r17-image-fallback";
  await repo.createCombo({ name: combo, models: ["codex/" + first, "codex/" + fallback] });
  await rate("codex", first, 2);
  await rate("codex", fallback, 3);
  upstream.mockImplementationOnce(async () => {
    vi.setSystemTime(start + 50);
    await rate("codex", fallback, 7);
    return Response.json({ error: { message: "Fixture unavailable" } }, { status: 500 });
  }).mockImplementationOnce(async (_url, options) => {
    expect(JSON.parse(options.body).model).toBe("r17-combo-next");
    await rate("codex", fallback, 9);
    return reply(images);
  });
  const response = await post(images, combo, { combo: true });
  expect(response.status).toBe(200);
  await response.text();
  expect(saved(response)).toMatchObject({ model: fallback, cost: 0.00077,
    meta: { attempts: 2, fallbacks: 1, pricingAt: iso(50), routedModel: "r17-combo-next" } });
  await assertTotals(1, 0.00077);
});

it("keeps the tariff for Codex usage delivered by a delayed image stream", async () => {
  const model = "r17-delayed-image";
  let stream;
  await rate("codex", model, 2);
  upstream.mockImplementationOnce(() => imageReply(new ReadableStream({ start: controller => { stream = controller; } })));
  const response = await post(images, model, { stream: true });
  expect(response.status).toBe(200);
  expect(db.get("SELECT count(*) AS n FROM usageHistory").n).toBe(0);
  await rate("codex", model, 6);
  stream.enqueue(new TextEncoder().encode(imageComplete() + imageComplete()));
  stream.close();
  expect(await response.text()).toContain("event: done");
  expect(saved(response)).toMatchObject({ cost: 0.00022, meta: { usageKind: "reported", pricing: { apiEquivalent: true } } });
  await assertTotals(1, 0.00022);
});

it("captures the fallback Codex Responses model before the upstream retry", async () => {
  const model = "gpt-image-2.5";
  const primary = "gpt-6-sol";
  const fallback = "gpt-5.6-terra";
  await rate("codex", primary, 2);
  await rate("codex", fallback, 3);
  try {
    upstream.mockImplementationOnce(async (_url, options) => {
      expect(JSON.parse(options.body).model).toBe(primary);
      vi.setSystemTime(start + 75);
      await rate("codex", fallback, 7);
      return Response.json({ error: { message: "model is not supported when using Codex" } }, { status: 400 });
    }).mockImplementationOnce(async (_url, options) => {
      expect(JSON.parse(options.body).model).toBe(fallback);
      await rate("codex", fallback, 9);
      return reply(images);
    });
    const response = await post(images, model, { body: { size: "1024x1024" } });
    expect(response.status).toBe(200);
    await response.text();
    expect(saved(response)).toMatchObject({ model, cost: 0.00077,
      meta: { routedModel: fallback, pricingAt: iso(75), pricing: { apiEquivalent: true } } });
    await assertTotals(1, 0.00077);
  } finally {
    await rate("codex", primary, null);
    await rate("codex", fallback, null);
  }
});

it("does not charge a failed Codex stream even if it produced a usage event", async () => {
  const model = "r17-stream-error-image";
  await rate("codex", model, 9);
  const error = event("response.failed", { response: { error: { message: "Image failed" } } });
  upstream.mockImplementationOnce(() => imageReply(imageComplete() + error));
  const response = await post(images, model, { stream: true });
  expect(await response.text()).toContain("event: error");
  expect(saved(response)).toMatchObject({ cost: 0, meta: { usageKind: "missing" } });
  await assertTotals(1, 0);
});

for (const fixture of [embeddings, decisions]) {
  it(`${fixture.path} does not charge usage in a provider error payload`, async () => {
    const model = "r17-error-payload";
    await rate(fixture.provider, model, 9);
    const payload = await reply(fixture).json();
    payload.error = { message: "Fixture failed" };
    upstream.mockImplementationOnce(() => Response.json(payload));
    const response = await post(fixture, model);
    expect(await response.json()).toEqual(payload);
    expect(saved(response)).toMatchObject({ cost: 0, meta: { usageKind: "missing" } });
    await assertTotals(1, 0);
  });
}

it.each([false, true])("never charges missing image usage or an upstream error (error=%s)", async failed => {
  const model = "r17-uncharged-image-" + failed;
  await rate("codex", model, 9);
  upstream.mockImplementationOnce(() => failed
    ? Response.json({ error: { message: "Image failed" }, usage: { input_tokens: 100, output_tokens: 10 } }, { status: 400 })
    : imageReply(event("response.output_item.done", { item: imageResult })));
  const response = await post(images, model);
  expect(response.status).toBe(failed ? 400 : 200);
  await response.text();
  expect(saved(response)).toMatchObject({ cost: 0, status: failed ? "error" : "ok",
    meta: { usageKind: "missing", usageReported: false } });
  await assertTotals(1, 0);
});
