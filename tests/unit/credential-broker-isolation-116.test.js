import { afterEach, beforeEach, expect, it, vi } from "vitest";
import dns from "node:dns";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createBroker } from "../../scripts/ops/credential-broker.mjs";
import { BaseExecutor } from "open-sse/executors/base.js";
import { DefaultExecutor } from "open-sse/executors/default.js";
import { brokerFetch, brokerModels, brokerTarget } from "open-sse/utils/credentialBroker.js";
import { POST as validateNode } from "@/app/api/provider-nodes/validate/route.js";
import { POST as validateConnection } from "@/app/api/providers/validate/route.js";
import { POST as createConnection } from "@/app/api/providers/route.js";
import { PUT as editConnection } from "@/app/api/providers/[id]/route.js";
import { listConnectionModels } from "@/lib/modelDiscovery/listConnectionModels.js";
import { buildModelsList } from "@/app/api/v1/models/route.js";

const { lookupNode, lookupConnection, insertConnection, updateConnection, activeConnections } = vi.hoisted(() => ({
  lookupNode: vi.fn(), lookupConnection: vi.fn(), insertConnection: vi.fn(), updateConnection: vi.fn(), activeConnections: vi.fn(),
}));
vi.mock("@/models", () => ({ getProviderNodeById: lookupNode, getProviderConnectionById: lookupConnection,
  createProviderConnection: insertConnection, updateProviderConnection: updateConnection }));
vi.mock("@/lib/observability/providerAudit", () => ({ withProviderAudit: handler => handler }));
vi.mock("@/lib/localDb", () => ({ getProviderConnections: activeConnections, getCombos: async () => [],
  getCustomModels: async () => [{ id: "outside-model", providerAlias: "anthropic-compatible-fixture" }],
  getModelAliases: async () => ({}),
}));
vi.mock("@/lib/codexListingCatalog", () => ({ codexListingFilter: async () => () => true }));
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));

const baseUrl = "https://upstream.invalid/v1";
const provider = "anthropic-compatible-fixture";
const alternate = "openai-compatible-responses-fixture";
const node = { baseUrl, type: "anthropic-compatible" };
const model = "allowed-model";
const reference = "broker:messages";
const secret = 'fixture-"upstream"-key';
const url = `${baseUrl}/messages`;
const config = {
  messages: { url, protocol: "anthropic-messages", key: secret, models: [model] },
  responses: { url: `${baseUrl}/responses`, key: "different-fixture-key", models: ["response-model"] },
};
const request = body => new Request("http://fixture.invalid", { method: "POST", body: JSON.stringify(body) });
const call = (ref = reference, data = node, fetch = vi.fn()) => ({ model, body: { model, stream: true }, stream: true,
  credentials: { apiKey: ref, providerSpecificData: data, runtimeTransport: { baseUrl: "https://other.invalid" } },
  directFetch: fetch, log: { debug: vi.fn() }, providerOverrides: { headers: { "x-api-key": "override", authorization: "override" } },
});

let dir, socket, sidecar, transport, send, direct, fixture;
beforeEach(async () => {
  lookupNode.mockReset();
  lookupNode.mockResolvedValue(node);
  dir = mkdtempSync(join(tmpdir(), "proxyroute-broker-"));
  socket = join(dir, "api.sock");
  vi.stubEnv("PROXYROUTE_BROKER_SOCKET", socket);
  transport = vi.fn(() => { throw new Error("Offline fixture: direct fetch is disabled"); });
  vi.stubGlobal("fetch", transport);
  direct = vi.fn(() => { throw new Error("Offline fixture: direct executor transport is disabled"); });
  fixture = (response, respond) => {
    respond(response);
    response.end("event: message_stop\ndata: {}\n\n");
  };
  send = vi.fn((_target, _options, callback) => new Writable({
    write(chunk, _encoding, done) {
      const response = new PassThrough();
      response.statusCode = 200;
      response.headers = { "content-type": "text/event-stream", "x-private": secret };
      fixture(response, callback, JSON.parse(chunk.toString("utf8")));
      done();
    },
  }));
  sidecar = createBroker(config, send);
  sidecar.listen(socket);
  await once(sidecar, "listening");
});

afterEach(async () => {
  await new Promise(resolve => sidecar.close(resolve));
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("sends Anthropic Messages through the scoped socket and constructs auth only in the sidecar", async () => {
  const executor = new DefaultExecutor(provider);
  const buildHeaders = vi.spyOn(executor, "buildHeaders");
  const result = await executor.execute(call(reference, { ...node, baseUrl: `${url}/` }, direct));
  expect(result.url).toBe(url);
  expect(result.headers).toEqual({});
  expect(buildHeaders).not.toHaveBeenCalled();
  expect(await result.response.text()).toBe("event: message_stop\ndata: {}\n\n");
  expect(result.response.headers.has("x-private")).toBe(false);
  expect(result.response.headers.has("x-api-key")).toBe(false);
  const [target, options] = send.mock.calls[0];
  expect(target).toBe(url);
  expect(options).toEqual({ method: "POST", agent: false, rejectUnauthorized: true, headers: {
    "x-api-key": secret, "anthropic-version": "2023-06-01", "content-type": "application/json",
    "accept-encoding": "identity", accept: "text/event-stream",
  } });
  expect(direct).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("keeps ordinary API keys on their existing transport", async () => {
  const executor = new BaseExecutor("openai", { baseUrl: `${baseUrl}/chat/completions` });
  const ordinary = vi.fn(async () => Response.json({ choices: [] }));
  const out = await executor.execute({ model, body: { model }, credentials: { apiKey: "direct-fixture-key" }, directFetch: ordinary });
  expect(await out.response.json()).toEqual({ choices: [] });
  expect(ordinary.mock.calls[0][1].headers.Authorization).toBe("Bearer direct-fixture-key");
  expect(send).not.toHaveBeenCalled();
});

it("checks management probes and discovery locally against the same endpoint, protocol, and model scope", async () => {
  expect(await (await validateConnection(request({ provider, apiKey: reference }))).json()).toEqual({ valid: true });
  expect(await (await validateNode(request({ type: node.type, baseUrl: url, apiKey: reference, modelId: model }))).json()).toEqual({ valid: true });
  expect(await (await validateNode(request({ type: "openai-compatible", apiType: "responses", baseUrl,
    apiKey: "broker:responses" }))).json()).toEqual({ valid: true });
  expect(await listConnectionModels({ provider, apiKey: reference, providerSpecificData: node })).toEqual({ models: [{ id: model }] });

  for (const input of [
    { type: node.type, baseUrl: "https://other.invalid/v1", apiKey: reference },
    { type: node.type, baseUrl, apiKey: reference, modelId: "outside-model" },
    { type: "openai-compatible", apiType: "chat", baseUrl, apiKey: reference },
    { type: "custom-embedding", baseUrl, apiKey: reference },
    { type: node.type, baseUrl, apiKey: "broker:bad!reference" },
  ]) expect(await (await validateNode(request(input))).json()).toMatchObject({ valid: false });
  expect(await (await validateConnection(request({ provider: "anthropic", apiKey: reference }))).json()).toMatchObject({ valid: false });
  expect(await listConnectionModels({ provider: "openai", apiKey: reference, providerSpecificData: node })).toMatchObject({ error: expect.any(String) });
  expect(await brokerModels("broker:responses", { baseUrl }, { provider: alternate })).toEqual(["response-model"]);
  expect(send).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("stores only the reference for compatible nodes and rejects unsupported or malformed assignments", async () => {
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  insertConnection.mockImplementation(async data => ({ id: "connection", ...data }));
  const res = await createConnection(request({ provider, apiKey: reference, name: "Fixture node" }));
  expect(res.status).toBe(201);
  const stored = insertConnection.mock.calls[0][0];
  expect(stored.apiKey).toBe(reference);
  expect(JSON.stringify(stored)).not.toContain(secret);
  expect((await res.json()).connection).not.toHaveProperty("apiKey");

  expect((await createConnection(request({ provider: "anthropic", apiKey: reference, name: "Unsupported protocol" }))).status).toBe(400);
  expect(insertConnection).toHaveBeenCalledTimes(1);
  lookupConnection.mockResolvedValue({ id: "connection", ...stored });
  expect((await editConnection(request({ apiKey: "broker:invalid!" }), {
    params: Promise.resolve({ id: "connection" }),
  })).status).toBe(400);
  expect(updateConnection).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("lists only broker-approved models for the active connection and does not cache a stale binding", async () => {
  const connection = { id: "connection", provider, apiKey: reference, isActive: true,
    providerSpecificData: { ...node, prefix: "messages-fixture", enabledModels: ["outside-model"] } };
  activeConnections.mockResolvedValue([connection]);
  const catalog = async () => (await buildModelsList(["llm"]))
    .filter(entry => entry.owned_by === "messages-fixture").map(entry => entry.id);
  expect(await catalog()).toEqual([`messages-fixture/${model}`]);
  activeConnections.mockResolvedValue([{ ...connection, providerSpecificData: { ...connection.providerSpecificData,
    baseUrl: "https://other.invalid/v1" } }]);
  expect(await catalog()).toEqual([]);
  expect(send).not.toHaveBeenCalled();
  expect(transport.mock.calls.every(([url]) => new URL(url).hostname !== "upstream.invalid")).toBe(true);
});

it("rejects invalid scope and keeps brokered credentials off direct transport even when the socket is unavailable", async () => {
  expect(() => createBroker({ messages: { ...config.messages, protocol: "openai-chat" } }, send)).toThrow(/Invalid credential broker/);
  expect(() => brokerTarget({ baseUrl: `${baseUrl}?` }, provider)).toThrow();
  expect(() => brokerTarget({ baseUrl: "https://user:password@upstream.invalid/v1" }, provider)).toThrow();
  const executor = new DefaultExecutor(provider);
  const badModel = call(reference, node, direct);
  badModel.body.model = "outside-model";
  const targetMismatch = await executor.execute(call("broker:responses", node, direct));
  expect(targetMismatch.response.status).toBe(403);
  await targetMismatch.response.body.cancel();
  const modelMismatch = await executor.execute(badModel);
  expect(modelMismatch.response.status).toBe(403);
  await modelMismatch.response.body.cancel();
  await expect(new DefaultExecutor("openai").execute(call(reference, node, direct))).rejects.toThrow("credential broker");
  vi.stubEnv("PROXYROUTE_BROKER_SOCKET", join(dir, "missing.sock"));
  await expect(executor.execute(call(reference, node, direct))).rejects.toThrow("Credential broker unavailable");
  expect(send).not.toHaveBeenCalled();
  expect(direct).not.toHaveBeenCalled();
  expect(transport).not.toHaveBeenCalled();
});

it("does not forward redirects or upstream errors containing credentials", async () => {
  for (const status of [307, 401]) {
    fixture = (response, respond) => {
      response.statusCode = status;
      response.headers.location = "https://other.invalid";
      respond(response);
      response.end(secret);
    };
    const response = await brokerFetch(reference, url, JSON.stringify({ model }));
    expect(response.status).toBe(status === 307 ? 502 : 401);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.text()).not.toContain(secret);
  }
  expect(send.mock.calls.map(([target]) => target)).toEqual([url, url]);
});

it("blocks a credential echo in a successful stream, including JSON escapes split across chunks", async () => {
  let upstream;
  fixture = (response, respond) => {
    upstream = response;
    respond(response);
    response.write("event: message_start\ndata: {}\n\n");
  };
  const response = await brokerFetch(reference, url, JSON.stringify({ model, stream: true }));
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  expect(decoder.decode((await reader.read()).value)).toBe("event: message_start\ndata: {}\n\n");
  const echo = JSON.stringify(secret);
  upstream.write(`data: {"text":${echo.slice(0, 12)}`);
  const prefix = decoder.decode((await reader.read()).value);
  expect(prefix).toBe('data: {"text":"');
  upstream.end(`${echo.slice(12)}}\n\n`);
  await expect(reader.read()).rejects.toThrow();
});
