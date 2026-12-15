import { beforeEach, describe, expect, it, vi } from "vitest";
import { handleImageGeneration } from "../../src/sse/handlers/imageGeneration.js";
import { handleSearch } from "../../src/sse/handlers/search.js";
import { handleTts } from "../../src/sse/handlers/tts.js";

const state = vi.hoisted(() => ({
  combo: { name: "Media", models: [] },
  blockedProviders: [],
  dispatch: vi.fn(),
  credentials: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: true }),
  getCombos: async () => [state.combo],
  getComboByName: async (name) => name === state.combo.name ? state.combo : null,
  getModelAliases: async () => ({ "voice-alias": "edge-tts/voice" }),
  getProviderNodes: async () => [],
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: async () => ({ requireApiKey: true }) }));
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [state.combo] }));
vi.mock("@/sse/services/requestKey.js", () => ({
  readRequestKey: async () => ({
    id: "media-key", access: { restricted: true, allow: [state.combo.name] },
    blockedProviders: state.blockedProviders,
  }),
}));
vi.mock("@/lib/usageDb.js", () => ({ saveRequestUsage: vi.fn() }));
vi.mock("@/lib/observability/mediaDispatch.js", () => ({ dispatchMedia: state.dispatch }));
vi.mock("@/sse/services/auth.js", () => ({
  extractApiKey: (request) => request.headers.get("x-api-key"),
  isValidApiKey: async () => true,
  getProviderCredentials: state.credentials,
  clearAccountError: vi.fn(),
  markAccountUnavailable: vi.fn(),
}));
vi.mock("@/sse/services/tokenRefresh.js", () => ({
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(),
}));

const post = (body) => new Request("data:,", {
  method: "POST",
  headers: { "x-api-key": crypto.randomUUID() },
  body: JSON.stringify(body),
});

beforeEach(() => {
  vi.resetAllMocks();
  state.credentials.mockResolvedValue({ connectionId: "account" });
  state.dispatch.mockImplementation(async () => ({ success: true, response: Response.json({ served: true }) }));
});

describe.each([
  { kind: "TTS", handle: handleTts, body: { model: "Media", input: "hello" }, blocked: "edge-tts", member: "voice-alias", fallback: "ollama-local/voice" },
  { kind: "search", handle: handleSearch, body: { provider: "Media", query: "hello" }, blocked: "searxng", member: "searxng", fallback: "tavily" },
  { kind: "image", handle: handleImageGeneration, body: { model: "Media", prompt: "hello" }, blocked: "sdwebui", member: "sdwebui/model", fallback: "comfyui/model" },
])("$kind combo provider policy", ({ handle, body, blocked, member, fallback }) => {
  it("returns 403 if its only credentialless member is blocked", async () => {
    state.combo.models = [member];
    state.blockedProviders = [blocked];

    const result = await handle(post(body));

    expect(result.status).toBe(403);
    expect((await result.json()).error.message).toContain(`Provider ${blocked} is disabled`);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.credentials).not.toHaveBeenCalled();
  });

  it("skips the blocked member and dispatches the allowed fallback", async () => {
    state.combo.models = [member, fallback];
    state.blockedProviders = [blocked];

    const result = await handle(post(body));

    expect(result.status).toBe(200);
    expect(state.dispatch).toHaveBeenCalledTimes(1);
    const [, args] = state.dispatch.mock.calls[0];
    expect(args.modelInfo?.provider ?? args.body?.provider ?? args.provider).toBe(fallback.split("/")[0]);
  });
});
