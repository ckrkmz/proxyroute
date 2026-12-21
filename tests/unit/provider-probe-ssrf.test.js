import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as suggest } from "@/app/api/providers/suggested-models/route.js";
import { POST as validate } from "@/app/api/provider-nodes/validate/route.js";
import { POST as create } from "@/app/api/provider-nodes/route.js";
import { PUT as edit } from "@/app/api/provider-nodes/[id]/route.js";
import { GET as models } from "@/app/api/providers/[id]/models/route.js";
import { POST as testPool } from "@/app/api/proxy-pools/[id]/test/route.js";

const mocks = vi.hoisted(() => ({
  createProviderNode: vi.fn(), getProviderNodeById: vi.fn(), updateProviderNode: vi.fn(),
  getProviderConnectionById: vi.fn(), getProxyPoolById: vi.fn(), updateProxyPool: vi.fn(),
  testProxyUrl: vi.fn(),
}));
vi.mock("@/models", () => ({ ...mocks, getProviderConnections: async () => [] }));
vi.mock("@/lib/observability/providerAudit", () => ({ withProviderAudit: (handler) => handler }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: mocks.testProxyUrl }));

const router = "https://router.example.test";
const privateUrl = "http://localhost/v1";
const privateRelay = "https://localhost/relay";
const publicUrl = "https://provider.example.test/v1";
const privateAddress = { address: "::1", family: 6 };
const publicAddress = { address: "93.184.216.34", family: 4 };
const context = { params: Promise.resolve({ id: "test" }) };
const nodeBody = { name: "Example", prefix: "example", apiType: "chat", baseUrl: privateUrl };
const bodyRequest = (method, body) => new Request(router, { method, body: JSON.stringify(body) });
const suggestion = (url) => new Request(`${router}/api/providers/suggested-models?${new URLSearchParams({ url, type: "opencode-go" })}`);

describe("provider URL probes", () => {
  let fetchMock;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", undefined);
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", undefined);
    vi.spyOn(dns.promises, "lookup").mockImplementation(async (host) => [host === "localhost" ? privateAddress : publicAddress]);
    fetchMock = vi.fn(async () => Response.json({ data: [{ id: "example-model" }] }));
    vi.stubGlobal("fetch", fetchMock);
    mocks.createProviderNode.mockImplementation(async (data) => data);
    mocks.updateProviderNode.mockImplementation(async (_id, data) => data);
    mocks.getProviderNodeById.mockResolvedValue({ type: "openai-compatible" });
    mocks.getProviderConnectionById.mockResolvedValue({ provider: "openai-compatible-test", providerSpecificData: { baseUrl: privateUrl } });
    mocks.getProxyPoolById.mockResolvedValue({ type: "vercel", proxyUrl: privateRelay });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["suggested models", () => suggest(suggestion(privateUrl)), 200],
    ["provider validation", () => validate(bodyRequest("POST", { baseUrl: privateUrl, apiKey: crypto.randomUUID() })), 200],
    ["node creation", () => create(bodyRequest("POST", nodeBody)), 201],
    ["node update", () => edit(bodyRequest("PUT", nodeBody), context), 200],
    ["stored model URL", () => models(new Request(router), context), 200],
    ["stored HTTPS relay", () => testPool(new Request(router), context), 200],
  ])("blocks %s by default and allows it when the operator opts in", async (_name, run, allowedStatus) => {
    const blocked = await run();
    expect(blocked.status).toBe(400);
    expect((await blocked.json()).error).toMatch(/Blocked URL:/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.createProviderNode).not.toHaveBeenCalled();
    expect(mocks.updateProviderNode).not.toHaveBeenCalled();
    expect(mocks.updateProxyPool).not.toHaveBeenCalled();

    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", new URL(privateUrl).origin);
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", new URL(privateRelay).origin);
    expect((await run()).status).toBe(allowedStatus);
  });

  it("checks DNS answers and redirected destinations before making requests", async () => {
    dns.promises.lookup.mockResolvedValueOnce([privateAddress]);
    expect((await suggest(suggestion(publicUrl))).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(Response.redirect(privateUrl));
    expect((await suggest(suggestion(publicUrl))).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(publicUrl,
      expect.objectContaining({ redirect: "manual", dispatcher: expect.any(Object) }));
  });

  it("does not forward provider credentials on a redirect", async () => {
    fetchMock.mockResolvedValueOnce(Response.redirect("https://other.example.test/models"));
    const response = await validate(bodyRequest("POST", { baseUrl: publicUrl, apiKey: crypto.randomUUID() }));
    expect(response.status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("delegates the forward proxy test to the central probe without a destination override", async () => {
    mocks.getProxyPoolById.mockResolvedValue({ type: "http", proxyUrl: privateUrl });
    mocks.testProxyUrl.mockResolvedValue({ ok: true, status: 200 });
    expect((await testPool(new Request(router), context)).status).toBe(200);
    expect(mocks.testProxyUrl).toHaveBeenCalledExactlyOnceWith({ proxyUrl: privateUrl });
  });
});
