import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureUsageTariff, saveRequestUsage } from "@/lib/usageDb.js";
import { currentInference } from "@/lib/observability/requestContext.js";
import { handleNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { handleForcedSSEToJson } from "../../open-sse/handlers/chatCore/sseToJsonHandler.js";
import { buildOnStreamComplete, handleStreamingResponse } from "../../open-sse/handlers/chatCore/streamingHandler.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { PROVIDER_MODELS } from "../../open-sse/config/providerModels.js";
import { handleComboChat } from "../../open-sse/services/combo.js";
import { createStreamController } from "../../open-sse/utils/streamHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import fixture from "../fixtures/pricing/usage-example.json";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/executors/index.js", () => ({
  getExecutor: () => ({ noAuth: true, execute }),
}));

vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
  saveRequestUsage: vi.fn(async () => {}),
  captureUsageTariff: vi.fn(async () => undefined),
}));

vi.mock("@/lib/observability/requestContext.js", () => ({
  currentInference: vi.fn(),
}));

const { expectedTokens, events, reasoning } = fixture;
const openAIUsage = events["openai-compatible"][0].usage;
const anthropicStart = events.anthropic[0];
const anthropicDelta = events.anthropic[1];

const chatChunk = {
  id: "chat-fixture",
  model: "fixture-actual-model",
  choices: [{ index: 0, delta: { content: "synthetic output" }, finish_reason: null }],
};
const chatFinish = {
  ...chatChunk,
  choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
};
const codexUsage = {
  input_tokens: expectedTokens.prompt_tokens,
  input_tokens_details: { cached_tokens: expectedTokens.cached_tokens, cache_creation_tokens: expectedTokens.cache_creation_input_tokens },
  output_tokens: expectedTokens.completion_tokens,
  output_tokens_details: { reasoning_tokens: reasoning },
  total_tokens: expectedTokens.total_tokens,
};

function context(provider = "openai", targetFormat = FORMATS.OPENAI) {
  return {
    provider, model: "fixture-route", targetFormat, sourceFormat: FORMATS.OPENAI,
    body: { messages: [{ role: "user", content: "fixture" }] },
    connectionId: "fixture-connection", clientRawRequest: { endpoint: "/v1/chat/completions" },
    requestStartTime: Date.now(), appendLog: vi.fn(), trackDone: vi.fn(),
    reqLogger: { logProviderResponse: vi.fn(), logConvertedResponse: vi.fn() },
  };
}

function sseEvent(event) {
  const frame = event.type ? `event: ${event.type}\n` : "";
  return `${frame}data: ${JSON.stringify(event)}\n\n`;
}

function eventResponse(...events) {
  return new Response(events.map(sseEvent).join(""), { headers: { "Content-Type": "text/event-stream" } });
}

async function startStream(ctx, providerResponse) {
  const callbacks = buildOnStreamComplete(ctx);
  return handleStreamingResponse({ ...ctx, ...callbacks, providerResponse, streamController: createStreamController() });
}

function savedUsage() {
  expect(saveRequestUsage).toHaveBeenCalledOnce();
  const [entry] = saveRequestUsage.mock.calls[0];
  expect(entry).not.toHaveProperty("meta");
  return entry;
}

beforeEach(() => {
  saveRequestUsage.mockClear();
  currentInference.mockReset();
});

describe("provider usage measurement", () => {
  it("records one raw OpenAI trailer after the client-visible estimate", async () => {
    const reported = { ...events["openai-compatible"][0], service_tier: "flex", model: chatChunk.model };
    const providerResponse = eventResponse(chatChunk, chatFinish, reported, reported);
    const { response } = await startStream(context(), providerResponse);
    expect(await response.text()).toContain('"estimated":true');
    expect(savedUsage()).toMatchObject({
      usageReported: true, usageKind: "reported", serviceTier: "flex", resolvedModel: chatChunk.model,
      tokens: { ...expectedTokens, reasoning_tokens: reasoning },
    });
  });

  it("records a usage trailer that ends without a newline", async () => {
    const raw = sseEvent(chatChunk) + sseEvent(chatFinish) + sseEvent(events["openai-compatible"][0]).trimEnd();
    const { response } = await startStream(context(), new Response(raw, { headers: { "Content-Type": "text/event-stream" } }));
    await response.text();
    expect(savedUsage()).toMatchObject({ usageKind: "reported", tokens: expectedTokens });
  });

  it.each([false, true])("distinguishes missing usage and reported zero (reported=%s)", async reported => {
    const usage = reported ? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } : {};
    const placeholder = { ...chatChunk, usage: { prompt_tokens: 0, completion_tokens: 0 } };
    const providerResponse = eventResponse(placeholder, chatFinish, { choices: [], usage });
    const { response } = await startStream(context(), providerResponse);
    await response.text();
    expect(savedUsage()).toMatchObject(reported
      ? { usageReported: true, usageKind: "reported", tokens: usage }
      : { usageReported: false, usageKind: "missing", tokens: null });
  });

  it("labels an explicit upstream estimate and keeps it free of display padding", async () => {
    const providerResponse = eventResponse(chatChunk, { ...chatFinish, usage: {
      prompt_tokens: 12, completion_tokens: 4, estimated: true,
    } });
    const { response } = await startStream(context(), providerResponse);
    await response.text();
    expect(savedUsage()).toMatchObject({
      usageKind: "estimated", usageReported: false,
      tokens: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 },
    });
  });

  it("preserves Anthropic's long-lived write subset and final cumulative output", async () => {
    const start = {
      ...anthropicStart,
      message: {
        ...anthropicStart.message, model: "claude-fixture-version",
        usage: { ...anthropicStart.message.usage, service_tier: "standard",
          cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 } },
      },
    };
    const finalDelta = { ...anthropicDelta, delta: { stop_reason: "end_turn" } };
    const { response } = await startStream(context("anthropic", FORMATS.CLAUDE), eventResponse(
      start, { ...anthropicDelta, usage: { output_tokens: 10 } }, finalDelta, finalDelta, { type: "message_stop" },
    ));
    await response.text();
    const entry = savedUsage();
    expect(entry).toMatchObject({
      usageKind: "reported", serviceTier: "standard", resolvedModel: "claude-fixture-version",
      tokens: { ...expectedTokens, cache_creation_1h_input_tokens: 30 },
    });
    expect(entry.tokens).not.toHaveProperty("reasoning_tokens");
  });

  it("sums Anthropic cache lifetimes once when the aggregate is absent", async () => {
    const ctx = context("anthropic", FORMATS.CLAUDE);
    await handleNonStreamingResponse({
      ...ctx, sourceFormat: FORMATS.CLAUDE,
      providerResponse: Response.json({ type: "message", content: [], usage: {
        input_tokens: 800, cache_read_input_tokens: 150, output_tokens: 200,
        cache_creation: { ephemeral_5m_input_tokens: 20, ephemeral_1h_input_tokens: 30 },
      } }),
    });
    expect(savedUsage()).toMatchObject({
      usageKind: "reported", tokens: { ...expectedTokens, cache_creation_1h_input_tokens: 30 },
    });
  });

  it("stores only observed counts when a stream ends without its usage trailer", async () => {
    const providerResponse = eventResponse({ ...chatChunk, usage: { prompt_tokens: 25, completion_tokens: 2 } });
    const { response } = await startStream(context(), providerResponse);
    await response.text();
    expect(savedUsage()).toMatchObject({
      usageKind: "partial", usageReported: true, tokens: { prompt_tokens: 25, completion_tokens: 2 },
    });
  });

  it("records a canceled Anthropic stream with the input it reported", async () => {
    const providerResponse = new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(sseEvent(anthropicStart))); },
    }), { headers: { "Content-Type": "text/event-stream" } });
    const streamController = createStreamController();
    const ctx = { ...context("anthropic", FORMATS.CLAUDE), sourceFormat: FORMATS.CLAUDE };
    const { response } = await handleStreamingResponse({
      ...ctx, ...buildOnStreamComplete(ctx), providerResponse, streamController,
    });
    const reader = response.body.getReader();
    await reader.read();
    await reader.cancel("fixture disconnect");
    await vi.waitFor(() => expect(saveRequestUsage).toHaveBeenCalledOnce());
    const entry = savedUsage();
    expect(entry).toMatchObject({ usageKind: "partial", usageReported: true, tokens: {
      prompt_tokens: expectedTokens.prompt_tokens, cached_tokens: expectedTokens.cached_tokens,
      cache_creation_input_tokens: expectedTokens.cache_creation_input_tokens,
    } });
    expect(entry.tokens).not.toHaveProperty("completion_tokens");
  });

  it("does not mistake Gemini thinking alone for a complete output count", async () => {
    await handleNonStreamingResponse({
      ...context("gemini", FORMATS.GEMINI),
      providerResponse: Response.json({
        candidates: [{ content: { parts: [{ text: "fixture" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 80, thoughtsTokenCount: 10 },
      }),
    });
    const entry = savedUsage();
    expect(entry).toMatchObject({ usageKind: "partial", usageReported: true,
      tokens: { prompt_tokens: 80, reasoning_tokens: 10 } });
    expect(entry.tokens).not.toHaveProperty("completion_tokens");
    expect(entry.tokens).not.toHaveProperty("total_tokens");
  });

  it("keeps Gemini cumulative candidate and reasoning counters across events", async () => {
    const { response } = await startStream(context("gemini", FORMATS.GEMINI), eventResponse(
      { response: { modelVersion: "gemini-fixture-version", usageMetadata: {
        promptTokenCount: 1000, cachedContentTokenCount: 150, candidatesTokenCount: 160,
      } } },
      { response: { usageMetadata: { thoughtsTokenCount: 40 }, candidates: [{ finishReason: "STOP" }] } },
    ));
    await response.text();
    expect(savedUsage()).toMatchObject({
      usageKind: "reported", resolvedModel: "gemini-fixture-version",
      tokens: { prompt_tokens: 1000, cached_tokens: 150, cache_creation_input_tokens: 0,
        completion_tokens: 200, reasoning_tokens: 40, total_tokens: 1200 },
    });
  });

  it("accounts for Gemini tool prompt tokens on the input side", async () => {
    await handleNonStreamingResponse({
      ...context("gemini", FORMATS.GEMINI),
      providerResponse: Response.json({
        candidates: [{ content: { parts: [{ text: "fixture" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 80, toolUsePromptTokenCount: 20, thoughtsTokenCount: 10,
          cachedContentTokenCount: 15, totalTokenCount: 140 },
      }),
    });
    expect(savedUsage()).toMatchObject({ usageKind: "reported", tokens: {
      prompt_tokens: 100, completion_tokens: 40, total_tokens: 140, cached_tokens: 15, reasoning_tokens: 10,
    } });
  });

  it("waits for a repeated Codex terminal event if the first one omits usage", async () => {
    const ctx = { ...context("codex", FORMATS.OPENAI_RESPONSES), sourceFormat: FORMATS.OPENAI_RESPONSES };
    const completed = { type: "response.completed", response: { id: "resp-fixture", status: "completed" } };
    const done = { type: "response.done", response: { ...completed.response, usage: codexUsage, service_tier: "priority" } };
    const { response } = await startStream(ctx, eventResponse(completed, done, done));
    expect(await response.text()).toContain("response.done");
    expect(savedUsage()).toMatchObject({ usageKind: "reported", serviceTier: "priority",
      tokens: { ...expectedTokens, reasoning_tokens: reasoning } });
  });

  it("accounts for original Codex usage on forced SSE-to-JSON conversion", async () => {
    const completed = { type: "response.completed", response: {
      model: "codex-fixture-version", service_tier: "priority", usage: codexUsage,
    } };
    const { response } = await handleForcedSSEToJson({
      ...context("codex", FORMATS.OPENAI_RESPONSES),
      providerResponse: eventResponse({ type: "response.created", response: { id: "resp-fixture" } }, completed, completed),
    });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(savedUsage()).toMatchObject({ usageKind: "reported", serviceTier: "priority",
      resolvedModel: "codex-fixture-version", tokens: { ...expectedTokens, reasoning_tokens: reasoning } });
  });

  it("does not turn an incomplete Responses conversion's synthetic zero into a measurement", async () => {
    await handleForcedSSEToJson({
      ...context("codex", FORMATS.OPENAI_RESPONSES),
      providerResponse: eventResponse({ type: "response.created", response: { id: "resp-fixture" } }),
    });
    expect(savedUsage()).toMatchObject({ usageKind: "missing", usageReported: false, tokens: null });
  });

  it.each([handleForcedSSEToJson, handleNonStreamingResponse])("captures raw usage when folding chat SSE into JSON (%s)", async handler => {
    const { response } = await handler({
      ...context(),
      providerResponse: eventResponse(chatChunk, chatFinish, events["openai-compatible"][0], { choices: [], usage: { completion_tokens: 200 } }),
    });
    expect((await response.json()).choices[0].message.content).toBe("synthetic output");
    expect(savedUsage()).toMatchObject({ usageKind: "reported", tokens: { ...expectedTokens, reasoning_tokens: reasoning } });
  });

  it("saves native Responses JSON counters before formatting the client response", async () => {
    const { response } = await handleNonStreamingResponse({
      ...context("openai", FORMATS.OPENAI_RESPONSES), sourceFormat: FORMATS.OPENAI_RESPONSES,
      providerResponse: Response.json({ object: "response", model: "actual-json-model", service_tier: "default",
        usage: codexUsage, output: [] }),
    });
    const json = await response.json();
    expect(json.usage.input_tokens).toBeGreaterThan(codexUsage.input_tokens);
    expect(savedUsage()).toMatchObject({ usageReported: true, usageKind: "reported", serviceTier: "default",
      resolvedModel: "actual-json-model", tokens: { ...expectedTokens, reasoning_tokens: reasoning } });
  });

  it("leaves a request already claimed by the inference accounting owner alone", async () => {
    currentInference.mockReturnValue({ usageStarted: true });
    await handleNonStreamingResponse({
      ...context(),
      providerResponse: Response.json({ choices: [], usage: openAIUsage }),
    });
    expect(saveRequestUsage).not.toHaveBeenCalled();
  });
});

describe("pricing metadata on recorded usage", () => {
  const inferenceStartedAt = "2026-04-23T11:59:00.123Z";
  const attemptStartedAt = "2026-04-23T11:59:45.456Z";
  const savedAt = "2026-04-23T12:01:00.789Z";

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(attemptStartedAt));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("prices JSON by the selected model and inference start despite client body and headers", async () => {
    currentInference.mockReturnValue({ startedAt: Date.parse(inferenceStartedAt) });
    const ctx = { ...context("openrouter"), model: "vendor/m:free" };
    const body = {
      ...ctx.body,
      model: "client-alias",
      pricingModel: "client-price-model",
      resolvedModel: "client-resolved-model",
      pricingAt: "2025-01-01T00:00:00.000Z",
      serviceTier: "client-tier",
      service_tier: "client-tier",
    };
    vi.setSystemTime(new Date(savedAt));
    await handleNonStreamingResponse({
      ...ctx,
      body,
      clientRawRequest: {
        ...ctx.clientRawRequest,
        body,
        headers: {
          "x-pricing-model": "header-price-model",
          "x-resolved-model": "header-resolved-model",
          "x-pricing-at": "2025-02-01T00:00:00.000Z",
          "x-service-tier": "header-tier",
        },
      },
      finalBody: { model: "vendor/m" },
      providerResponse: Response.json({ model: "vendor/m", service_tier: "flex", choices: [], usage: openAIUsage }),
    });

    expect(savedUsage()).toMatchObject({
      provider: "openrouter", model: "vendor/m:free", pricingModel: "vendor/m:free",
      resolvedModel: "vendor/m", serviceTier: "flex", pricingAt: inferenceStartedAt, timestamp: savedAt,
    });
  });

  it("records one pricing entry for repeated SSE finals with a dated response model", async () => {
    const ctx = {
      ...context("codex", FORMATS.OPENAI_RESPONSES), model: "gpt-qa-5", sourceFormat: FORMATS.OPENAI_RESPONSES,
    };
    const completed = { type: "response.completed", response: { id: "resp-pricing", status: "completed" } };
    const done = { type: "response.done", response: {
      ...completed.response, model: "gpt-qa-5-2026-04-23", service_tier: "priority", usage: codexUsage,
    } };
    const upstream = new TransformStream();
    const writer = upstream.writable.getWriter();
    const encoder = new TextEncoder();
    const { response } = await startStream(ctx, new Response(upstream.readable, {
      headers: { "Content-Type": "text/event-stream" },
    }));
    const clientStream = response.text();
    await writer.write(encoder.encode(sseEvent(completed)));
    vi.setSystemTime(new Date(savedAt));
    await writer.write(encoder.encode(sseEvent(done) + sseEvent(done)));
    await writer.close();

    expect(await clientStream).toContain("response.done");
    expect(savedUsage()).toMatchObject({
      provider: "codex", model: "gpt-qa-5", pricingModel: "gpt-qa-5",
      resolvedModel: "gpt-qa-5-2026-04-23", serviceTier: "priority", usageKind: "reported",
      pricingAt: attemptStartedAt, timestamp: savedAt,
    });
  });

  it.each([
    ["forced conversion", handleForcedSSEToJson],
    ["non-streaming handler", handleNonStreamingResponse],
  ])(
    "preserves the :tee route when converting SSE to JSON through %s", async (_path, handler) => {
      const ctx = { ...context("chutes"), model: "vendor/m:tee" };
      const chunk = { ...chatChunk, model: "vendor/m" };
      const finish = { ...chatFinish, model: "vendor/m" };
      const trailer = { model: "vendor/m", service_tier: "default", choices: [], usage: openAIUsage };
      vi.setSystemTime(new Date(savedAt));
      const { response } = await handler({ ...ctx, providerResponse: eventResponse(chunk, finish, trailer) });

      expect((await response.json()).choices[0].message.content).toBe("synthetic output");
      expect(savedUsage()).toMatchObject({
        provider: "chutes", model: "vendor/m:tee", pricingModel: "vendor/m:tee",
        resolvedModel: "vendor/m", serviceTier: "default", pricingAt: attemptStartedAt, timestamp: savedAt,
      });
    },
  );

  it.each(["gpt-qa-5", "gpt-qa-5(high)", "gpt-qa-5-2026-04-23-pro"])(
    "keeps the exact OpenAI route %s even when the wire model is shorter", async model => {
      const ctx = { ...context("openai"), model, translatedBody: { model: "gpt-qa-5" } };
      vi.setSystemTime(new Date(savedAt));
      await handleNonStreamingResponse({
        ...ctx,
        providerResponse: Response.json({
          model: "gpt-qa-5-2026-04-23", service_tier: "default", choices: [], usage: openAIUsage,
        }),
      });
      expect(savedUsage()).toMatchObject({
        provider: "openai", pricingModel: model, resolvedModel: "gpt-qa-5-2026-04-23",
        serviceTier: "default", pricingAt: attemptStartedAt, timestamp: savedAt,
      });
    },
  );

  it("omits pricingAt when there is no inference or attempt start", async () => {
    const ctx = { ...context(), requestStartTime: undefined };
    vi.setSystemTime(new Date(savedAt));
    await handleNonStreamingResponse({
      ...ctx,
      providerResponse: Response.json({ choices: [], usage: openAIUsage }),
    });

    const entry = savedUsage();
    expect(entry).not.toHaveProperty("pricingAt");
    expect(entry).toMatchObject({ pricingModel: "fixture-route", timestamp: savedAt });
  });

  it("records the successful combo fallback with the original inference start", async () => {
    currentInference.mockReturnValue({ startedAt: Date.parse(inferenceStartedAt) });
    const body = { ...context().body, model: "pricing-combo" };
    const models = ["openai/fixture-primary", "openrouter/vendor/fallback:free"];
    const handleSingleModel = vi.fn()
      .mockResolvedValueOnce(Response.json({ error: { message: "Bad request" } }, { status: 400 }))
      .mockImplementationOnce(async (attemptBody, route) => {
        const [provider, ...modelParts] = route.split("/");
        const ctx = context(provider);
        vi.setSystemTime(new Date(savedAt));
        const { response } = await handleNonStreamingResponse({
          ...ctx, body: attemptBody, model: modelParts.join("/"),
          providerResponse: Response.json({
            model: "vendor/fallback", service_tier: "default", choices: [], usage: openAIUsage,
          }),
        });
        return response;
      });
    const response = await handleComboChat({
      body, models, handleSingleModel, comboStrategy: "fallback", log: { info: vi.fn(), warn: vi.fn() },
    });

    expect(response.status).toBe(200);
    expect(handleSingleModel.mock.calls).toEqual(models.map(model => [body, model]));
    expect(savedUsage()).toMatchObject({
      provider: "openrouter", model: "vendor/fallback:free", pricingModel: "vendor/fallback:free",
      resolvedModel: "vendor/fallback", serviceTier: "default", pricingAt: inferenceStartedAt, timestamp: savedAt,
    });
  });
});

describe("local route evidence from chatCore", () => {
  const reply = { model: "reported-model", choices: [], usage: openAIUsage, routedModel: "response-spoof" };

  function dispatch(provider, model, response, stream = false) {
    const body = { ...context().body, model: "client-alias", stream, routedModel: "body-spoof" };
    execute.mockResolvedValueOnce({ response, headers: {}, transformedBody: { model: "executor-rewrite" } });
    return handleChatCore({
      modelInfo: { provider, model }, body, credentials: { providerSpecificData: {} },
      clientRawRequest: { body, endpoint: "/v1/chat/completions", headers: { "x-routed-model": "header-spoof" } },
      log: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
  }

  function checkRoute(provider, pricingModel, product, model = pricingModel) {
    expect(execute.mock.lastCall[0].body.model).toBe(product);
    const entry = savedUsage();
    expect(entry).toMatchObject({ provider, model, pricingModel, resolvedModel: reply.model });
    if (pricingModel === product) expect(entry).not.toHaveProperty("routedModel");
    else expect(entry.routedModel).toBe(product);
  }

  beforeEach(() => execute.mockReset());

  it("allows provider traffic when local tariff capture fails", async () => {
    captureUsageTariff.mockRejectedValueOnce(new Error("fixture tariff read failed"));
    const result = await dispatch("openai", "gpt-qa-5(high)", Response.json(reply));
    expect(result.response.status).toBe(200);
    expect(captureUsageTariff).toHaveBeenLastCalledWith("openai", "gpt-qa-5(high)", "gpt-qa-5");
    expect(savedUsage().tariffEvidence).toMatchObject({ pricingModel: "gpt-qa-5(high)", select: undefined });
  });

  it.each([
    ["openai", "gpt-qa-5(high)", "gpt-qa-5"],
    ["openai", "gpt-qa-5(8192)", "gpt-qa-5"],
    ["openai", "gpt-qa-5-2026-04-23", "gpt-qa-5-2026-04-23"],
    ["openrouter", "vendor/m:free(high)", "vendor/m:free"],
    ["deepseek", "deepseek-v4-pro-max", "deepseek-v4-pro"],
    ["deepseek", "deepseek-v4-pro-none", "deepseek-v4-pro"],
    ["deepseek", "deepseek-v4.1-flash", "deepseek-flash"],
  ])("records only the local JSON mapping for %s/%s", async (provider, model, product) => {
    await dispatch(provider, model, Response.json(reply));
    checkRoute(provider, model, product);
  });

  it.each([
    ["gpt-qa-7 (high)", "gpt-qa-7(high)", "gpt-qa-7"],
    ["gpt-qa-7(high) ", "gpt-qa-7(high)", "gpt-qa-7"],
    ["lab/My Model-v2  (8192) ", "lab/My Model-v2(8192)", "lab/My Model-v2"],
    ["lab/My Model-v2", "lab/My Model-v2", "lab/My Model-v2"],
    ["lab/My Model (custom) ", "lab/My Model (custom) ", "lab/My Model"],
  ])("normalizes only the final thinking suffix spacing for JSON %j", async (model, pricingModel, product) => {
    await dispatch("openai", model, Response.json(reply));
    checkRoute("openai", pricingModel, product, model);
  });

  it("retains the original spelling when streaming a numeric budget", async () => {
    const model = "gpt-qa-7 (8192) ";
    const { response } = await dispatch("openai", model, eventResponse(chatChunk, chatFinish, reply, reply), true);
    await response.text();
    checkRoute("openai", "gpt-qa-7(8192)", "gpt-qa-7", model);
  });

  it("uses a custom upstreamModelId for a stream with repeated trailers", async () => {
    const models = PROVIDER_MODELS.openai;
    const custom = { id: "custom-route", upstreamModelId: "vendor/custom-2026-04-23:tee" };
    PROVIDER_MODELS.openai = [...models, custom];
    try {
      const { response } = await dispatch("openai", custom.id, eventResponse(chatChunk, chatFinish, reply, reply), true);
      await response.text();
      checkRoute("openai", custom.id, custom.upstreamModelId);
    } finally {
      PROVIDER_MODELS.openai = models;
    }
  });

  it.each([
    ["gpt-6.3-astra[1m]", "gpt-6.3-astra"],
    ["gpt-6.3-astra[1m] (high) ", "gpt-6.3-astra", "gpt-6.3-astra[1m](high)"],
    ["gpt-5.6-sol-review", "gpt-5.6-sol"],
  ])("keeps the local product for %s when folding Codex SSE to JSON", async (model, product, pricingModel = model) => {
    const completed = { type: "response.completed", response: {
      id: "resp-route", model: reply.model, status: "completed", output: [], usage: codexUsage,
    } };
    const { response } = await dispatch("codex", model, eventResponse(completed));
    await response.json();
    checkRoute("codex", pricingModel, product, model);
  });

  it.each(["vendor/m:free(high)", "vendor/m:free (high)"])("records the successful fallback %s", async model => {
    const models = ["openai/gpt-qa-5(high)", "openrouter/" + model];
    await handleComboChat({
      body: { ...context().body, model: "combo" }, models, comboStrategy: "fallback",
      log: { info: vi.fn(), warn: vi.fn() },
      handleSingleModel: async (_, route) => {
        const [provider, ...parts] = route.split("/");
        const upstream = route === models[0]
          ? Response.json({ error: { message: "Bad request" } }, { status: 400 })
          : Response.json(reply);
        return (await dispatch(provider, parts.join("/"), upstream)).response;
      },
    });
    expect(execute).toHaveBeenCalledTimes(2);
    checkRoute("openrouter", "vendor/m:free(high)", "vendor/m:free", model);
  });
});
