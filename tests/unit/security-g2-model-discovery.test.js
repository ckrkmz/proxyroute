import { afterEach, beforeEach, expect, it, vi } from "vitest";
import dns from "node:dns";

const mocks = vi.hoisted(() => ({
  connections: vi.fn(),
  resolveKiro: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnections: mocks.connections,
  getCombos: async () => [],
  getCustomModels: async () => [],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/codexListingCatalog", () => ({ codexListingFilter: async () => () => true }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null,
  filterModelsListForKey: async (_key, data) => data,
}));
vi.mock("open-sse/services/kiroModels.js", () => ({ resolveKiroModels: mocks.resolveKiro }));

import { GET } from "@/app/api/v1/models/route.js";
import { GET as getModel } from "@/app/api/v1/models/[...model]/route.js";

const request = new Request("http://localhost/v1/models");
const kiro = id => ({ id, provider: "kiro", isActive: true });
async function ids() {
  const response = await GET(request);
  expect(response.status).toBe(200);
  return (await response.json()).data.map(model => model.id);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  // No upstream calls; unrelated free providers can appear in the model list.
  vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 503 })));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("coalesces live discovery across list and lookup and refreshes after 60 seconds", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  mocks.connections.mockResolvedValue([kiro("first")]);
  let finish;
  mocks.resolveKiro.mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const pendingList = ids();
  const pendingLookup = getModel(request, { params: { model: ["kr", "live-first"] } });
  await vi.waitFor(() => expect(mocks.resolveKiro).toHaveBeenCalledOnce());
  finish({ models: [{ id: "live-first" }] });
  expect(await pendingList).toContain("kr/live-first");
  expect((await pendingLookup).status).toBe(200);
  expect(await ids()).toContain("kr/live-first");
  expect(mocks.resolveKiro).toHaveBeenCalledOnce();

  vi.setSystemTime(Date.now() + 60_000);
  mocks.resolveKiro.mockResolvedValue({ models: [{ id: "live-second" }] });
  expect(await ids()).toContain("kr/live-second");
  expect(mocks.resolveKiro).toHaveBeenCalledTimes(2);
});

it("keeps resolver results partitioned by connection and briefly caches unavailable catalogs", async () => {
  mocks.connections.mockResolvedValue([kiro("unavailable")]);
  mocks.resolveKiro.mockResolvedValueOnce(null);
  await Promise.all([ids(), ids()]);
  await ids();
  expect(mocks.resolveKiro).toHaveBeenCalledOnce();

  mocks.connections.mockResolvedValue([kiro("available")]);
  mocks.resolveKiro.mockResolvedValue({ models: [{ id: "available-model" }] });
  expect(await ids()).toContain("kr/available-model");
  expect(mocks.resolveKiro).toHaveBeenCalledTimes(2);
});

it("also coalesces compatible-provider discovery", async () => {
  mocks.connections.mockResolvedValue([{
    id: "compatible",
    provider: "openai-compatible-chat-fixture",
    isActive: true,
    apiKey: "fixture",
    providerSpecificData: { baseUrl: "https://provider.example.test/v1" },
  }]);
  const fetch = vi.fn(async url => new URL(url).hostname === "provider.example.test"
    ? Response.json({ data: [{ id: "compatible-model" }] })
    : new Response(null, { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  const lists = await Promise.all([ids(), ids()]);
  expect(lists.every(list => list.some(id => id.endsWith("/compatible-model")))).toBe(true);
  expect(fetch.mock.calls.filter(([url]) => new URL(url).hostname === "provider.example.test")).toHaveLength(1);
});
