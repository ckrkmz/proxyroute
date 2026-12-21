import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  transport: vi.fn(),
  agent: vi.fn(),
}));
vi.mock("@/models", () => ({
  getProviderConnectionById: mocks.read,
  updateProviderConnection: mocks.update,
  createProviderConnection: mocks.create,
  getProviderConnections: async () => [],
}));
vi.mock("@/lib/localDb", () => ({
  getProviderConnectionById: mocks.read,
  updateProviderConnection: mocks.update,
}));
vi.mock("@/lib/observability/providerAudit", () => ({ withProviderAudit: (handler) => handler }));
vi.mock("undici", async (importOriginal) => ({
  ...await importOriginal(),
  Agent: class { constructor(options) { this.options = options; mocks.agent(options); } },
  fetch: mocks.transport,
}));

import { PUT } from "@/app/api/providers/[id]/route.js";
import { testSingleConnection } from "@/app/api/providers/[id]/test/testUtils.js";
import { POST as gitlab } from "@/app/api/oauth/gitlab/pat/route.js";
import { POST as validate } from "@/app/api/providers/validate/route.js";
import { POST as mimo } from "@/app/api/oauth/xiaomi-mimo/api-key/route.js";
import { builtinLoopbackProvider, hasConfigurableProviderBase } from "@/lib/network/providerUrlPolicy.js";
import { proxyAwareFetch, resetDirectDispatchersForTests } from "open-sse/utils/proxyFetch.js";

const base = "https://provider.example.test/v1";
const resolved = { address: "93.184.216.34", family: 4 };
const loopback = { address: "::1", family: 6 };
const reserved = { address: "::", family: 6 };
const endpoint = "https://router.example.test/";
const context = { params: Promise.resolve({ id: "connection" }) };
const request = (body, method = "POST") => new Request(endpoint, { method, body: JSON.stringify(body) });
const connection = (provider, baseUrl = base) => ({
  provider, authType: "apikey", apiKey: crypto.randomUUID(), providerSpecificData: { baseUrl },
});
const guarded = { guardProviderUrl: true };
const probeBody = (provider, url) => {
  const apiKey = crypto.randomUUID();
  if (provider === "gitlab") return { token: apiKey, baseUrl: url };
  if (provider === "mimo") return { apiKey: `sk-${apiKey}`, baseUrl: url };
  return { provider: "azure", apiKey, providerSpecificData: { azureEndpoint: url } };
};
const probes = [["gitlab", gitlab], ["azure", validate], ["mimo", mimo]];

beforeEach(() => {
  vi.resetAllMocks();
  resetDirectDispatchersForTests();
  vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", undefined);
  vi.stubEnv("NO_PROXY", "*");
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([resolved]);
  vi.stubGlobal("fetch", vi.fn());
  mocks.update.mockImplementation(async (_id, data) => data);
  mocks.create.mockResolvedValue({ id: "new" });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("saved provider URLs", () => {
  it.each(["openai-compatible-a", "anthropic-compatible-a", "custom-embedding-a"])(
    "rejects the merged URL for %s before saving",
    async (provider) => {
      mocks.read.mockResolvedValue(connection(provider));
      dns.promises.lookup.mockResolvedValue([loopback]);
      const response = await PUT(request({ providerSpecificData: { unrelated: true } }, "PUT"), context);
      expect(response.status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
    },
  );

  it("allows a private compatible URL when the operator opts in", async () => {
    mocks.read.mockResolvedValue(connection("openai-compatible-a"));
    dns.promises.lookup.mockResolvedValue([loopback]);
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", new URL(base).origin);
    const response = await PUT(request({ providerSpecificData: { baseUrl: base } }, "PUT"), context);
    expect(response.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledWith("connection", { providerSpecificData: { baseUrl: base } });
  });

  it.each(["openai-compatible-a", "anthropic-compatible-a", "custom-embedding-a"])(
    "blocks an imported %s URL before sending credentials",
    async (provider) => {
      mocks.read.mockResolvedValue(connection(provider));
      dns.promises.lookup.mockResolvedValue([loopback]);
      expect(await testSingleConnection("connection")).toMatchObject({ valid: false, error: expect.stringMatching(/^Blocked URL:/) });
      expect(fetch).not.toHaveBeenCalled();
      expect(mocks.transport).not.toHaveBeenCalled();
    },
  );

  it("treats an Anthropic-compatible probe redirect as a failed test", async () => {
    mocks.read.mockResolvedValue(connection("anthropic-compatible-a"));
    fetch.mockResolvedValue(Response.redirect("https://other.example.test/"));
    expect(await testSingleConnection("connection")).toMatchObject({ valid: false });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ redirect: "manual", dispatcher: expect.any(Object) }));
  });
});

describe("configurable inference dispatch", () => {
  function socketAnswer(answer) {
    vi.spyOn(dns, "lookup").mockImplementation((_host, _options, cb) => cb(null, [answer]));
    mocks.transport.mockImplementation(async (url, options) => {
      await new Promise((resolve, reject) => options.dispatcher.options.connect.lookup(
        new URL(url).hostname, { all: true }, (err) => err ? reject(err) : resolve(),
      ));
      return new Response(null, { status: 200 });
    });
  }

  it("rejects a private DNS answer at socket lookup after a public precheck", async () => {
    socketAnswer(loopback);
    await expect(proxyAwareFetch(base, {}, guarded)).rejects.toThrow("hostname resolves to an internal host");
    expect(dns.promises.lookup).toHaveBeenCalledTimes(1);
    expect(dns.lookup).toHaveBeenCalledTimes(1);
  });

  it("permits loopback with opt-in but always rejects an unspecified socket answer", async () => {
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", new URL(base).origin);
    socketAnswer(loopback);
    expect((await proxyAwareFetch(base, {}, guarded)).ok).toBe(true);
    socketAnswer(reserved);
    await expect(proxyAwareFetch(base, {}, guarded)).rejects.toThrow("hostname resolves to an internal host");
  });

  it("rejects a forbidden IP literal before Undici can skip the lookup callback", async () => {
    await expect(proxyAwareFetch(`http://[${loopback.address}]/`, {}, guarded)).rejects.toThrow("Blocked URL");
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it("does not follow a credentialed upstream redirect", async () => {
    mocks.transport.mockResolvedValue(Response.redirect("https://other.example.test/"));
    await expect(proxyAwareFetch(base, { headers: { "x-api-key": crypto.randomUUID() } }, guarded)).rejects.toThrow("Upstream returned a redirect");
    expect(mocks.transport).toHaveBeenCalledExactlyOnceWith(base, expect.objectContaining({ redirect: "manual" }));
  });

  it("only grants stock Ollama a loopback exception", async () => {
    mocks.transport.mockResolvedValue(new Response(null, { status: 200 }));
    dns.promises.lookup.mockResolvedValue([loopback]);
    const builtinLoopback = builtinLoopbackProvider("ollama-local");
    expect((await proxyAwareFetch("http://localhost:11434/api/chat", {}, { builtinLoopback })).ok).toBe(true);
    const guardProviderUrl = hasConfigurableProviderBase("ollama-local", { baseUrl: base });
    await expect(proxyAwareFetch(base, {}, { guardProviderUrl })).rejects.toThrow("internal host");
    expect(mocks.transport).toHaveBeenCalledTimes(1);
  });
});

describe.each(probes)("%s credential probe", (provider, handler) => {
  it.each(["?", "#", "?query=value", "#fragment"])("rejects a base URL containing %s", async (suffix) => {
    const res = await handler(request(probeBody(provider, base + suffix)));
    expect(res.status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("blocks internal DNS results before fetching", async () => {
    dns.promises.lookup.mockResolvedValue([loopback]);
    expect((await handler(request(probeBody(provider, base)))).status).toBe(400);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("does not follow a redirect or expose the upstream response body", async () => {
    const upstreamBody = crypto.randomUUID();
    fetch.mockResolvedValue(new Response(upstreamBody, { status: 307, headers: { Location: "https://other.example.test/" } }));
    const res = await handler(request(probeBody(provider, base)));
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ upstreamStatus: 307 });
    expect(body).not.toContain(upstreamBody);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(expect.any(String), expect.objectContaining({ redirect: "manual", dispatcher: expect.any(Object) }));
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
