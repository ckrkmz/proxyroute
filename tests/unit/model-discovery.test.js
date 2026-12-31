import { mkdtemp, rm } from "node:fs/promises";
import dns from "node:dns";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { diffDiscoveryModels } from "@/lib/modelDiscovery/diff.js";

const mocks = vi.hoisted(() => ({ list: vi.fn(), connections: vi.fn(), pricingRefresh: vi.fn() }));
vi.mock("@/lib/modelCatalog/sync.js", () => ({ requestPricingRefresh: mocks.pricingRefresh }));
vi.mock("@/lib/modelDiscovery/listConnectionModels.js", async (importOriginal) => ({
  ...await importOriginal(),
  listConnectionModels: mocks.list,
}));
vi.mock("@/lib/db/repos/connectionsRepo.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderConnections: mocks.connections,
}));

describe("diffDiscoveryModels", () => {
  it("excludes registry IDs and upstream aliases, every custom kind, disabled IDs, and earlier discoveries", () => {
    expect(diffDiscoveryModels({
      liveModels: ["registry", "upstream", "custom", "disabled", "removed", "new", "new"].map(id => ({ id })),
      registryModels: [{ id: "registry", upstreamModelId: "upstream" }],
      customModels: [{ id: "custom", type: "stt" }],
      disabledIds: ["disabled"],
      seenIds: ["removed"],
    })).toEqual([{ id: "new", name: "new" }]);
  });

  it("drops non-chat IDs and provider-declared non-chat models", () => {
    const names = ["Embed", "TTS", "whisper", "transcription", "moderation", "dall-e", "image", "realtime", "audio", "speech", "rerank"];
    expect(diffDiscoveryModels({
      liveModels: [
        ...names.map(name => ({ id: `vendor-${name}-1` })),
        { id: "opaque-1", type: "video" },
        { id: "opaque-2", capabilities: { type: "stt" } },
        { id: "opaque-3", architecture: { output_modalities: ["image"] } },
        { id: "opaque-4", supportedGenerationMethods: ["predict"] },
        { id: "opaque-5", isChat: false },
        { id: "opaque-6", architecture: { modality: "text->video" } },
        { id: "multimodal", architecture: { input_modalities: ["image", "text"], output_modalities: ["text"] } },
      ],
    })).toEqual([{ id: "multimodal", name: "multimodal" }]);
  });

  it("validates IDs and strips control characters from names", () => {
    expect(diffDiscoveryModels({
      liveModels: [
        null, { id: 123 }, { id: "" }, { id: "  " }, { id: "two words" }, { id: "a\t" },
        { id: "a\u0000b" }, { id: "a\u0085b" }, { id: "a\u202Eb" }, { id: "a".repeat(201) },
        { id: "  vendor/model:v1  ", name: `  Nice\u0000\u202e ${"x".repeat(200)}  ` },
        { id: "z".repeat(200), name: 123 },
      ],
    })).toEqual([
      { id: "vendor/model:v1", name: `Nice ${"x".repeat(115)}` },
      { id: "z".repeat(200), name: "z".repeat(120) },
    ]);
  });

  it.each([
    ["gemini", { name: "models/next", displayName: "Gemini Next", supportedGenerationMethods: ["generateContent"] }, "next", "Gemini Next"],
    ["qoder", { id: "qoder/new-tier" }, "new-tier", "new-tier"],
    ["nous", { id: "nous/vendor/new-id" }, "vendor/new-id", "vendor/new-id"],
    ["openrouter", { id: "vendor/new-id" }, "vendor/new-id", "vendor/new-id"],
    ["ollama-local", { model: "new:latest" }, "new:latest", "new:latest"],
  ])("uses the routed model ID for %s", (provider, model, id, name) => {
    expect(diffDiscoveryModels({ provider, liveModels: [model] })).toEqual([{ id, name }]);
    expect(diffDiscoveryModels({ provider, liveModels: [model], registryModels: [{ id }] })).toEqual([]);
  });
});

describe("shared listing", () => {
  afterEach(() => vi.restoreAllMocks());

  it("lists raw Codex models for discovery and still shows review variants in the picker", async () => {
    const { listConnectionModels } = await vi.importActual("@/lib/modelDiscovery/listConnectionModels.js");
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      Response.json({ models: [{ slug: "gpt-test-model", display_name: "Test Model" }] }));
    const connection = { id: "codex-listing-test", provider: "codex", accessToken: "example-token" };
    const raw = await listConnectionModels(connection, { discovery: true });
    const picker = await listConnectionModels(connection);
    expect(raw.models.map(({ id }) => id)).toEqual(["gpt-test-model"]);
    expect(picker.models.map(({ id }) => id)).toEqual(["gpt-test-model", "gpt-test-model-review"]);
  });

  it("sends Gemini credentials in a header and never logs upstream response bodies", async () => {
    const { listConnectionModels } = await vi.importActual("@/lib/modelDiscovery/listConnectionModels.js");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response("body with echoed example-key", { status: 401 }));
    expect(await listConnectionModels({ provider: "gemini", apiKey: "example-key" })).toMatchObject({ status: 401 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://generativelanguage.googleapis.com/v1beta/models",
      expect.objectContaining({ headers: expect.objectContaining({ "x-goog-api-key": "example-key" }) }));
    expect(warn).toHaveBeenCalledExactlyOnceWith("[provider models]", "gemini", 401);
  });

  it("blocks private Kimchi catalog URLs before the discovery request is sent", async () => {
    const { listConnectionModels } = await vi.importActual("@/lib/modelDiscovery/listConnectionModels.js");
    const fetchMock = vi.spyOn(globalThis, "fetch");
    vi.stubEnv("ALLOW_PRIVATE_PROVIDER_URLS", "false");
    try {
      expect(await listConnectionModels({
        provider: "kimchi", accessToken: "kimchi-fixture",
        providerSpecificData: { kimchiEndpoint: "http://127.0.0.1" },
      }, { discovery: true })).toMatchObject({ warning: expect.any(String) });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reuses the OpenCode public catalog for connected free providers without changing the picker API", async () => {
    const { listConnectionModels } = await vi.importActual("@/lib/modelDiscovery/listConnectionModels.js");
    vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [
      { id: "paid-only" }, { name: "new-chat-free" }, { id: "deepseek-v4-flash-free" },
    ] }));
    const connection = { provider: "opencode" };
    expect(await listConnectionModels(connection)).toMatchObject({ status: 400 });
    expect((await listConnectionModels(connection, { discovery: true })).models.map(({ id }) => id))
      .toEqual(["new-chat-free"]);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://opencode.ai/zen/v1/models", expect.objectContaining({
      headers: { "x-opencode-client": "desktop" },
    }));
  });
});

describe("model discovery job", () => {
  let directory, db, runModelDiscovery, startModelDiscovery, getModelDiscoveryState, getCustomModels, deleteCustomModel;
  let getNotificationsRepo, listAuditEntries;
  const connection = (provider, id = provider, extra = {}) => ({ id, provider, isActive: true, ...extra });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), "proxyroute-discovery-test-"));
    vi.stubEnv("DATA_DIR", directory);
    ({ runModelDiscovery, startModelDiscovery, getModelDiscoveryState } = await import("@/lib/modelDiscovery/sync.js"));
    ({ getCustomModels, deleteCustomModel } = await import("@/lib/db/repos/aliasRepo.js"));
    ({ getNotificationsRepo } = await import("@/lib/db/repos/notificationsRepo.js"));
    ({ listAuditEntries } = await import("@/lib/db/repos/auditRepo.js"));
    db = await (await import("@/lib/db/driver.js")).getAdapter();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubEnv("MODEL_DISCOVERY_MAX_NEW", "25");
    db.run("DELETE FROM kv WHERE scope IN ('customModels', 'disabledModels', 'modelDiscovery')");
    db.run("DELETE FROM notifications");
    db.run("DELETE FROM auditLog");
  });

  afterEach(() => vi.useRealTimers());
  afterAll(async () => {
    db?.close();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  });

  it("keeps flooded IDs seen and sends one info notice without adding them", async () => {
    vi.stubEnv("MODEL_DISCOVERY_MAX_NEW", "2");
    mocks.connections.mockResolvedValue([connection("openrouter")]);
    mocks.list.mockResolvedValue({ models: ["new-a", "new-b", "new-c"].map(id => ({ id })) });
    const first = await runModelDiscovery();
    expect(first.providers.openrouter).toEqual({ status: "skip", reason: "flood guard", available: 3 });
    expect(await getCustomModels()).toEqual([]);
    vi.stubEnv("MODEL_DISCOVERY_MAX_NEW", "25");
    expect((await runModelDiscovery()).providers.openrouter).toEqual({ status: "ok", added: 0 });
    const { notifications, unread } = (await getNotificationsRepo()).inbox();
    expect(unread).toBe(1);
    expect(notifications).toMatchObject([{ severity: "info", label: "3 new models available on openrouter, add from the provider page" }]);
  });

  it("adds once at the limit and records history, an inbox notice and a system audit entry", async () => {
    vi.stubEnv("MODEL_DISCOVERY_MAX_NEW", "1");
    mocks.connections.mockResolvedValue([connection("codex")]);
    mocks.list.mockResolvedValue({ models: [{ id: "gpt-discovery-integration", name: "Discovery Test" }] });
    expect((await runModelDiscovery()).added).toBe(1);
    expect(mocks.pricingRefresh).toHaveBeenCalledOnce();
    expect(await getCustomModels()).toEqual([
      { providerAlias: "cx", id: "gpt-discovery-integration", name: "Discovery Test", type: "llm" },
    ]);
    const state = await getModelDiscoveryState();
    expect(state).toMatchObject({
      running: false, lastRun: expect.any(String),
      recentAdditions: [{ provider: "codex", id: "gpt-discovery-integration", at: expect.any(Number) }],
    });
    expect((await getNotificationsRepo()).inbox().notifications).toMatchObject([
      { severity: "info", label: "1 new model added: cx/gpt-discovery-integration" },
    ]);
    expect(await listAuditEntries({ page: 1, pageSize: 10 })).toMatchObject([
      { actor: "system", action: "model.discovery.add", target: "cx/gpt-discovery-integration" },
    ]);
    await deleteCustomModel({ providerAlias: "cx", id: "gpt-discovery-integration" });
    expect((await runModelDiscovery()).added).toBe(0);
    expect(await getCustomModels()).toEqual([]);
  });

  it("only publishes new models present across active accounts and preserves disabled IDs", async () => {
    const { disableModels } = await import("@/lib/db/repos/disabledModelsRepo.js");
    await disableModels("cx", ["gpt-discovery-disabled"]);
    mocks.connections.mockResolvedValue([connection("codex", "alpha"), connection("codex", "beta")]);
    mocks.list.mockImplementation(async ({ id }) => ({
      models: ["gpt-discovery-shared", "gpt-discovery-disabled", `gpt-discovery-${id}`].map(id => ({ id })),
    }));
    expect((await runModelDiscovery()).added).toBe(1);
    expect(await getCustomModels()).toMatchObject([{ id: "gpt-discovery-shared" }]);
  });

  it("isolates failures, chooses one active connection per provider, and skips unsupported providers", async () => {
    mocks.connections.mockResolvedValue([
      connection("codex", "disabled", { isActive: false }),
      connection("codex", "unknown"),
      connection("codex", "healthy", { testStatus: "active" }),
      connection("codex", "another", { testStatus: "active" }),
      connection("openai"),
      connection("unsupported-test-provider"),
    ]);
    mocks.list.mockImplementation(async ({ provider }) => {
      if (provider === "codex") throw new Error("private-token");
      return { models: [{ id: "fresh-chat" }] };
    });
    const result = await runModelDiscovery();
    expect(result.providers).toMatchObject({
      codex: { status: "error" }, openai: { status: "ok", added: 1 },
      "unsupported-test-provider": { status: "skip", reason: "unsupported" },
    });
    expect(JSON.stringify(await getModelDiscoveryState())).not.toContain("private-token");
    expect(mocks.list.mock.calls.map(([c]) => c.id)).toEqual(["healthy", "openai"]);
    expect(mocks.list.mock.calls[0][1]).toMatchObject({ discovery: true, signal: expect.any(AbortSignal) });
  });

  it("bounds the run to four concurrent catalogs, aborts hung listings, and rejects concurrent runs", async () => {
    vi.useFakeTimers();
    mocks.connections.mockResolvedValue(["codex", "openai", "gemini", "anthropic", "xai"].map(id => connection(id)));
    mocks.list.mockImplementationOnce(() => new Promise(() => {}));
    const releases = [];
    mocks.list.mockImplementation(() => new Promise(resolve => { releases.push(resolve); }));
    const pending = runModelDiscovery();
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.list).toHaveBeenCalledTimes(4);
    expect(await runModelDiscovery()).toBeNull();
    releases.shift()({ models: [] });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.list).toHaveBeenCalledTimes(5);
    releases.forEach(resolve => resolve({ models: [] }));
    await vi.advanceTimersByTimeAsync(20_000);
    expect((await pending).providers.codex).toEqual({ status: "error", reason: "timeout" });
    expect(mocks.list.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it("discovers on the hourly default and requests pricing in the same discovery round", async () => {
    vi.useFakeTimers();
    vi.stubEnv("MODEL_DISCOVERY", "");
    vi.stubEnv("MODEL_DISCOVERY_INTERVAL_HOURS", "");
    mocks.connections.mockResolvedValue([connection("codex")]);
    mocks.list.mockResolvedValue({ models: [] });
    startModelDiscovery();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(mocks.list).toHaveBeenCalledOnce();
    mocks.list.mockResolvedValue({ models: [{ id: "gpt-discovery-next-hour" }] });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await getCustomModels()).toMatchObject([{ id: "gpt-discovery-next-hour" }]);
    expect(mocks.pricingRefresh).toHaveBeenCalledOnce();
    vi.clearAllTimers();
  });
});
