import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseUsageRange } from "@/lib/usage/range.js";
import { usageExport } from "@/lib/usage/export.js";

const { fetchUpstream } = vi.hoisted(() => ({ fetchUpstream: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", async original => ({
  ...await original(), proxyAwareFetch: fetchUpstream,
}));

const dir = mkdtempSync(join(tmpdir(), "inference-json-usage-"));
const provider = "openai-compatible-chat-fixture";
const claude = "anthropic-compatible-fixture";
const responses = "openai-compatible-responses-fixture";
const baseUrl = "https://fixture.invalid/v1";
const chat = "/v1/chat/completions";
const messages = [{ role: "user", content: "hi" }];
const usage = { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 };
const completion = { id: "x", object: "chat.completion", model: "m1",
  choices: [{ index: 0, message: { role: "assistant", content: "from-B" }, finish_reason: "stop" }] };
let db, repo, routes, key, second;

beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dir);
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  repo = await import("@/lib/db/index.js");
  await repo.updateSettings({ requireApiKey: true });
  key = await repo.createApiKey("usage fixture", "machine");
  await repo.createProviderNode({ id: provider, type: "openai-compatible", name: "fixture", prefix: "fixture", apiType: "chat", baseUrl });
  const connect = (id, name, apiType) => repo.createProviderConnection({
    provider: id, name, authType: "apikey", apiKey: "fixture-" + name, providerSpecificData: { baseUrl, apiType },
  });
  await connect(provider, "first", "chat");
  second = await connect(provider, "second", "chat");
  await connect(claude, "claude");
  await connect(responses, "responses", "responses");
  await connect("gemini", "gemini");
  for (const id of [provider, "gemini"]) {
    await repo.updatePricing({ [id]: { m1: { input: 1, output: 2 } } });
  }
  routes = {
    [chat]: (await import("@/app/api/v1/chat/completions/route.js")).POST,
    "/v1/messages": (await import("@/app/api/v1/messages/route.js")).POST,
    "/v1/responses": (await import("@/app/api/v1/responses/route.js")).POST,
  };
}, 30000);

beforeEach(() => {
  fetchUpstream.mockReset();
  db.exec("DELETE FROM usageHistory; DELETE FROM usageDaily; DELETE FROM _meta WHERE key='totalRequestsLifetime'");
});
afterAll(() => {
  db?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function post(body, endpoint = chat, clientKey = key) {
  return routes[endpoint](new Request("http://localhost" + endpoint, { method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + clientKey.key },
    body: JSON.stringify({ model: "fixture/m1", messages, max_tokens: 5, ...body }),
  }));
}

async function expectAccounting(response, { input = 3, output = 2, reported = true, cost = 7e-6, clientKey = key, meta = {} } = {}) {
  expect(response.status).toBe(200);
  const id = response.headers.get("x-request-id");
  expect(id).toBeTruthy();
  await vi.waitFor(() => expect(db.all("SELECT id FROM usageHistory")).toHaveLength(1));
  const [row] = db.all("SELECT * FROM usageHistory");
  expect(row).toMatchObject({ requestId: id, promptTokens: input, completionTokens: output, status: "ok" });
  if (reported) expect(JSON.parse(row.tokens)).toMatchObject({ prompt_tokens: input, completion_tokens: output });
  else expect(JSON.parse(row.tokens)).toEqual({});
  expect(JSON.parse(row.meta)).toMatchObject({ usageReported: reported, attempts: 1, ...meta });
  const days = db.all("SELECT data FROM usageDaily");
  expect(days).toHaveLength(1);
  const day = JSON.parse(days[0].data);
  const counts = { requests: 1, promptTokens: input, completionTokens: output };
  expect(day).toMatchObject(reported ? counts : { requests: 1, promptTokens: null, completionTokens: null });
  expect(db.get("SELECT value FROM _meta WHERE key='totalRequestsLifetime'").value).toBe("1");
  const { byApiKey } = await repo.getUsageStats("all");
  expect(Object.values(byApiKey)).toEqual([expect.objectContaining({ ...counts, keyId: clientKey.id })]);
  for (const storedCost of [row.cost, day.cost, Object.values(byApiKey)[0].cost]) {
    if (cost === 0) expect(storedCost).toBe(0);
    else expect(storedCost).toBeCloseTo(cost, 12);
  }
  return row;
}

it.each([undefined, false])("records the raw JSON completion once (stream=%s)", async stream => {
  fetchUpstream.mockResolvedValueOnce(Response.json({ ...completion, usage }));
  const response = await post({ stream });
  expect(fetchUpstream.mock.calls[0][0]).toBe(baseUrl + "/chat/completions");
  expect(response.headers.get("content-type")).toContain("application/json");
  expect((await response.json()).choices).toEqual(completion.choices);
  const row = await expectAccounting(response);
  expect(JSON.parse(row.tokens)).toMatchObject(usage);
});

it.each([false, true])("distinguishes missing usage from reported zero (reported=%s)", async reported => {
  const zero = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  fetchUpstream.mockResolvedValueOnce(Response.json(reported ? { ...completion, usage: zero } : completion));
  const response = await post({ stream: false });
  expect((await response.json()).choices).toEqual(completion.choices);
  await expectAccounting(response, { input: 0, output: 0, cost: 0, reported });
});

const content = [{ type: "text", text: "from-B" }];
const nativeCases = [
  { id: claude, endpoint: "/v1/messages", body: {}, reply: { type: "message", content },
    upstream: { role: "assistant", stop_reason: "end_turn",
      usage: { input_tokens: 1, cache_read_input_tokens: 2, output_tokens: 2 } }, cachedTokens: 2, halfRateCost: 6e-6 },
  { id: responses, endpoint: "/v1/responses", body: { input: "hi", messages: undefined }, reply: { object: "response" },
    upstream: { output: [], usage: { input_tokens: 3, input_tokens_details: { cached_tokens: 1 }, output_tokens: 2 } },
    cachedTokens: 1, halfRateCost: 6.5e-6 },
];

it.each(nativeCases.flatMap(fixture => [
  [fixture.endpoint, 1, 7e-6, fixture],
  [fixture.endpoint, 0.5, fixture.halfRateCost, fixture],
  [fixture.endpoint, undefined, null, fixture],
]))("records native %s with cache rate %s (cost %s)", async (endpoint, cached, cost, fixture) => {
  const { id, body, reply, upstream, cachedTokens } = fixture;
  const rates = { input: 1, output: 2, ...(cached === undefined ? {} : { cached }) };
  // Updating an exact model replaces its rates, including removal of a prior cache rate.
  await repo.updatePricing({ [id]: { m1: rates } });
  fetchUpstream.mockResolvedValueOnce(Response.json({ ...reply, ...upstream }));
  const response = await post({ model: id + "/m1", stream: false, ...body }, endpoint);
  expect(await response.json()).toMatchObject(reply);
  const costStatus = cost === null ? "unknown" : "priced";
  const row = await expectAccounting(response, { cost: cost ?? 0, meta: { costStatus } });
  expect(JSON.parse(row.tokens).cached_tokens).toBe(cachedTokens);
  const { pricing } = JSON.parse(row.meta);
  expect(pricing.source).toBe("user");
  expect(pricing.rates).toEqual(rates);

  const range = parseUsageRange(new URLSearchParams("period=all"));
  const reports = await repo.getUsageReports();
  expect(await usageExport(reports, range, "json").json()).toMatchObject([
    { requestId: row.requestId, inputTokens: 3, outputTokens: 2, cachedTokens, cost, costStatus },
  ]);
  if (cost === null) {
    const [header, line] = (await usageExport(reports, range, "csv").text()).split("\r\n");
    expect(line.split(",")[header.split(",").indexOf("cost")]).toBe("");
    const report = reports.analytics(range);
    expect(report.measurements.unknownCosts).toBe(1);
    expect(report.totals).toMatchObject({ inputTokens: 3, outputTokens: 2, cachedTokens, estimatedCost: 0 });
  }
});

it("records Gemini usageMetadata before chat translation", async () => {
  fetchUpstream.mockResolvedValueOnce(Response.json({ candidates: [{ content: { parts: [{ text: "from-B" }] } }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } }));
  const response = await post({ model: "gemini/m1", stream: false });
  expect((await response.json()).choices[0].message.content).toBe("from-B");
  await expectAccounting(response);
});

it("records one usage trailer for a streamed completion", async () => {
  const events = [
    { choices: [{ index: 0, delta: { content: "from-B" } }] },
    { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { choices: [], usage },
  ];
  const sse = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n";
  fetchUpstream.mockResolvedValueOnce(new Response(sse, { headers: { "content-type": "text/event-stream" } }));
  const response = await post({ stream: true });
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(await response.text()).toContain("[DONE]");
  await expectAccounting(response);
});

it("records only the successful account after a 429 fallback", async () => {
  await repo.updatePricing({ [provider]: { m1: { input: 1, output: 2 } } });
  fetchUpstream.mockImplementationOnce(async () => {
    await repo.updatePricing({ [provider]: { m1: { input: 9, output: 9 } } });
    return Response.json({ error: "quota exceeded" }, { status: 429 });
  })
    .mockResolvedValueOnce(Response.json({ ...completion, usage }));
  try {
    const response = await post({});
    expect(fetchUpstream).toHaveBeenCalledTimes(2);
    expect((await response.json()).choices).toEqual(completion.choices);
    await expectAccounting(response, { meta: { attempts: 2, fallbacks: 1, finalConnectionId: second.id } });
  } finally {
    await repo.updatePricing({ [provider]: { m1: { input: 1, output: 2 } } });
  }
});

function pricedReply(stream, details) {
  if (!stream) return Response.json({ ...completion, ...details });
  const events = [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }, { choices: [], ...details }];
  const sse = events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n";
  return new Response(sse, { headers: { "content-type": "text/event-stream" } });
}

it.each([false, true])("freezes concurrent requests at the same millisecond with reversed completion (stream=%s)", async stream => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const startedAt = "2026-12-30T10:00:00.000Z";
  const completedAt = "2026-12-30T09:59:59.750Z";
  const model = "same-clock-r16";
  const rates = value => ({ [provider]: { [model]: { input: value, output: value } } });
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  const replies = [Promise.withResolvers(), Promise.withResolvers()];
  const send = () => post({ model: "fixture/" + model + "(high)", stream,
    pricingAt: "1900-01-01T00:00:00.000Z", routedModel: "client-spoof", tariffEvidence: { pricingModel: "client-spoof" } });
  for (const [i, reply] of replies.entries()) fetchUpstream.mockImplementationOnce(() => {
    entered[i].resolve();
    return reply.promise;
  });
  try {
    vi.setSystemTime(new Date(startedAt));
    await repo.updatePricing(rates(0));
    const first = send();
    await entered[0].promise;
    await repo.updatePricing(rates(4));
    const second = send();
    await entered[1].promise;
    vi.setSystemTime(new Date(completedAt));
    await repo.resetPricing(provider, model);
    replies[1].resolve(pricedReply(stream, { usage }));
    const newer = await second;
    expect(newer.status).toBe(200);
    await newer.text();
    replies[0].resolve(pricedReply(stream, { usage }));
    const older = await first;
    expect(older.status).toBe(200);
    await older.text();
    await vi.waitFor(() => expect(db.all("SELECT id FROM usageHistory")).toHaveLength(2));
    const rows = db.all("SELECT * FROM usageHistory ORDER BY id");
    const meta = rows.map(row => JSON.parse(row.meta));
    expect(rows.map(row => row.requestId)).toEqual([newer, older].map(r => r.headers.get("x-request-id")));
    expect(rows.map(row => row.cost)).toEqual([0.00002, 0]);
    expect(meta.map(item => item.costStatus)).toEqual(["priced", "free"]);
    expect(meta[0].pricing.version).not.toBe(meta[1].pricing.version);
    for (const item of meta) expect(item).toMatchObject({ pricingAt: startedAt,
      pricingModel: model + "(high)", routedModel: model, tariffBasis: "request-v1" });
    expect(rows.map(row => row.timestamp)).toEqual([completedAt, completedAt]);
    expect(JSON.parse(db.get("SELECT data FROM usageDaily").data)).toMatchObject({ requests: 2, cost: 0.00002 });
    const all = parseUsageRange(new URLSearchParams("period=all"));
    const reports = await repo.getUsageReports();
    expect(reports.analytics(all).totals).toMatchObject({ requests: 2, estimatedCost: 0.00002 });
    expect(await usageExport(reports, all, "json").json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ cost: 0, costStatus: "free" }),
      expect.objectContaining({ cost: 0.00002, costStatus: "priced" }),
    ]));
  } finally {
    for (const reply of replies) reply.resolve(pricedReply(stream, { usage }));
    vi.useRealTimers();
  }
});

it.each([false, true])("selects the upstream tier and measured context from the original catalog (stream=%s)", async stream => {
  const model = "response-tier-r16-" + stream;
  const { saveTariffSnapshot } = await import("@/lib/db/repos/tariffHistoryRepo.js");
  const publish = (at, rates) => saveTariffSnapshot({
    source: "litellm", checkedAt: at, syncedAt: at, providers: { [provider]: { [model]: rates } },
  });
  const hour = stream ? "09" : "08";
  const before = `2026-12-30T${hour}:00:00.000Z`;
  const start = `2026-12-30T${hour}:00:00.500Z`;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(start));
    await publish(before, { input: 1, output: 1, serviceTiers: {
      flex: { input: 2, output: 2, tiers: [{ above: 2, input: 3, output: 5 }] },
    } });
    const version = db.get("SELECT version FROM tariffVersions WHERE model = ?", [model]).version;
    fetchUpstream.mockImplementationOnce(async () => {
      await publish(start, { input: 6, output: 6, serviceTiers: { flex: { input: 7, output: 7 } } });
      return pricedReply(stream, { usage, service_tier: "flex" });
    });
    const response = await post({ model: "fixture/" + model, stream, service_tier: "default" });
    await response.text();
    await expectAccounting(response, { cost: 0.000019, meta: { serviceTier: "flex",
      pricing: { contextAbove: 2, tariffVersion: version, rates: { input: 3, output: 5 } },
    } });
  } finally {
    vi.useRealTimers();
  }
});

it("preserves the original tariff through consecutive legacy price writes", async () => {
  const model = "legacy-writer-r16";
  const update = rates => db.run("INSERT OR REPLACE INTO kv VALUES ('pricing', ?, ?)", [
    provider, JSON.stringify({ [model]: rates, m1: { input: 1, output: 2 } }),
  ]);
  await repo.updatePricing({ [provider]: { [model]: { input: 7, output: 7 } } });
  update({ input: 3, output: 3, updatedAt: new Date().toISOString() });
  fetchUpstream.mockImplementationOnce(async () => {
    update({ input: 4, output: 4, updatedAt: new Date().toISOString() });
    return pricedReply(false, { usage });
  });
  const response = await post({ model: "fixture/" + model, stream: false });
  await response.text();
  await expectAccounting(response, { cost: 0.000015, meta: { pricing: { source: "user", rates: { input: 3, output: 3 } } } });
});

it("captures a different provider's tariff when the combo moves to its fallback", async () => {
  const model = "provider-fallback-r16";
  await repo.createCombo({ name: model, models: ["fixture/" + model, "gemini/" + model] });
  await repo.updatePricing({ [provider]: { [model]: { input: 2, output: 2 } },
    gemini: { [model]: { input: 3, output: 3 } } });
  fetchUpstream.mockImplementationOnce(async () => {
    await repo.updatePricing({ gemini: { [model]: { input: 8, output: 8 } } });
    return Response.json({ error: { message: "Bad request" } }, { status: 400 });
  }).mockImplementationOnce(async () => {
    await repo.updatePricing({ gemini: { [model]: { input: 9, output: 9 } } });
    return Response.json({ candidates: [{ content: { parts: [{ text: "fallback" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 } });
  });
  const response = await post({ model, stream: false });
  await response.text();
  const row = await expectAccounting(response, { cost: 0.00004, meta: {
    attempts: 2, fallbacks: 1, pricing: { ref: "gemini/" + model },
  } });
  expect(row.provider).toBe("gemini");
});

it("uses frozen free rates when folding upstream Responses SSE to JSON", async () => {
  const model = "forced-json-r16";
  await repo.updatePricing({ [responses]: { [model]: { input: 0, output: 0 } } });
  fetchUpstream.mockImplementationOnce(async () => {
    await repo.updatePricing({ [responses]: { [model]: { input: 8, output: 8 } } });
    const event = { type: "response.completed", response: { id: "resp-r16", status: "completed",
      output: [], usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 } } };
    return new Response("event: response.completed\ndata: " + JSON.stringify(event) + "\n\n",
      { headers: { "content-type": "text/event-stream" } });
  });
  const response = await post({ model: responses + "/" + model, input: "hi", messages: undefined, stream: false }, "/v1/responses");
  expect(response.headers.get("content-type")).toContain("application/json");
  await response.json();
  await expectAccounting(response, { cost: 0, meta: { costStatus: "free" } });
});

it.each([0, -250])("keeps a tariff added during the request out of accounting (clock shift %d ms)", async shift => {
  const model = "late-override-r16-" + shift;
  const start = Date.parse("2026-12-30T10:10:00.000Z");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(start);
    fetchUpstream.mockImplementationOnce(async () => {
      vi.setSystemTime(start + shift);
      await repo.updatePricing({ [provider]: { [model]: { input: 4, output: 4 } } });
      return pricedReply(false, { usage });
    });
    const response = await post({ model: "fixture/" + model, stream: false });
    await response.text();
    await expectAccounting(response, { cost: 0, meta: { costStatus: "pending", tariffBasis: "request-v1" } });
    for (let pass = 0; pass < 2; pass++) {
      const { reconcilePendingUsage } = await import("@/lib/db/repos/usageRepo.js");
      expect(await reconcilePendingUsage()).toMatchObject({ reconciled: 0 });
    }
    expect(JSON.parse(db.get("SELECT data FROM usageDaily").data)).toMatchObject({ cost: 0, pendingCosts: 1 });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps budget settlement as the only accounting writer", async () => {
  const clientKey = await repo.createApiKey("budget fixture", "machine", { budget: { provider, model: "m1",
    inputTokenCeiling: 10, tokenLimit: 100, costLimitMicros: 100, inputRate: 2000000, outputRate: 3000000, tariffDate: "2026-11-23" } });
  fetchUpstream.mockResolvedValueOnce(Response.json({ ...completion, usage }));
  const response = await post({ stream: false }, chat, clientKey);
  expect((await response.json()).choices).toEqual(completion.choices);
  const row = await expectAccounting(response, { clientKey, cost: 12e-6 });
  expect(db.all("SELECT requestId,state,actualMicros FROM budgetReservations")).toEqual([
    { requestId: row.requestId, state: "settled", actualMicros: 12 },
  ]);
});
