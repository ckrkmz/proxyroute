import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  upstream: vi.fn(),
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(() => ({ shouldFallback: false })),
  observeConnection: vi.fn(),
  keys: new Map(),
}));

vi.mock("open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...await importOriginal(),
  proxyAwareFetch: mocks.upstream,
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: async () => ({ requireApiKey: false }),
  getModelAliases: async () => ({}),
  getComboByName: async () => null,
  getProviderNodes: async () => [],
}));
vi.mock("@/lib/db/repos/apiKeysRepo.js", async (importOriginal) => ({
  ...await importOriginal(),
  getApiKeyByKey: async (key) => mocks.keys.get(key) ?? null,
}));
vi.mock("@/lib/usageDb.js", () => ({
  trackPendingRequest: vi.fn(),
  appendRequestLog: vi.fn(async () => {}),
  saveRequestDetail: vi.fn(async () => {}),
}));
vi.mock("@/lib/db/repos/usageRepo.js", async (importOriginal) => ({
  ...await importOriginal(),
  saveRequestUsage: vi.fn(async () => {}),
}));
vi.mock("@/lib/observability/providerHealth.js", () => ({
  observeConnection: mocks.observeConnection,
}));
vi.mock("@/sse/services/auth.js", async (importOriginal) => ({
  ...await importOriginal(),
  getProviderCredentials: mocks.getProviderCredentials,
  markAccountUnavailable: mocks.markAccountUnavailable,
}));
vi.mock("@/sse/services/tokenRefresh.js", async (importOriginal) => ({
  ...await importOriginal(),
  checkAndRefreshToken: async (_provider, credentials) => credentials,
  updateProviderCredentials: vi.fn(async () => {}),
}));

import { CodexExecutor } from "open-sse/executors/codex.js";
import { POST as chat } from "@/app/api/v1/chat/completions/route.js";
import { POST as responses } from "@/app/api/v1/responses/route.js";
import { POST as compact } from "@/app/api/v1/responses/compact/route.js";
import { POST as messages } from "@/app/api/v1/messages/route.js";
import { POST as countTokens } from "@/app/api/v1/messages/count_tokens/route.js";
import { filterModelsListForKey, keyAccessForRecord } from "@/sse/services/keyAccess.js";
import { DAYBREAK_BLUE_UNAVAILABLE } from "open-sse/config/accessPrograms.js";

const chatInput = { messages: [{ role: "user", content: "hello" }] };
const responsesInput = { input: "hello" };
const sources = [
  ["/v1/chat/completions", chat, chatInput],
  ["/v1/responses", responses, responsesInput],
  ["/v1/responses/compact", compact, responsesInput],
  ["/v1/messages", messages, { ...chatInput, max_tokens: 64 }],
];
const blueFlag = { cyber: "daybreak_blue" };
let blueKey, ordinaryKey, connections;

beforeEach(() => {
  vi.clearAllMocks();
  blueKey = randomUUID();
  ordinaryKey = randomUUID();
  mocks.keys.clear();
  mocks.keys.set(blueKey, { id: "blue", accessProgram: "daybreak_blue", isActive: true });
  mocks.keys.set(ordinaryKey, { id: "ordinary", accessProgram: null, isActive: true });
  // Fresh ids per test: the access-program skip list is module state.
  connections = [randomUUID()];
  mocks.getProviderCredentials.mockImplementation(async (_provider, exclude) => {
    const connectionId = connections.find(id => !exclude?.has(id));
    return connectionId ? { connectionId, connectionName: connectionId, accessToken: `token-${connectionId}` } : null;
  });
  mocks.markAccountUnavailable.mockResolvedValue({ shouldFallback: false });
  mocks.upstream.mockImplementation(async () => Response.json({ error: { message: "fixture stop" } }, { status: 400 }));
});
afterEach(() => vi.restoreAllMocks());

function request(path, body, key, model = "cx/gpt-6-sol") {
  return new Request(`data:${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(key && { Authorization: `Bearer ${key}` }) },
    body: JSON.stringify({ model, ...body }),
  });
}

const sent = () => JSON.parse(mocks.upstream.mock.calls.at(-1)[1].body);

describe("Daybreak Blue wire policy", () => {
  it.each([...sources, ["/v1/messages/count_tokens", countTokens, chatInput]])(
    "rejects extended context before credential lookup on %s", async (path, route, input) => {
      const denied = await route(request(path, input, blueKey, "cx/gpt-6-sol[1M]"));
      expect(denied.status).toBe(403);
      expect(await denied.json()).toMatchObject({ error: { code: "permission_denied", message: DAYBREAK_BLUE_UNAVAILABLE } });
      expect(mocks.getProviderCredentials).not.toHaveBeenCalled();
      expect(mocks.upstream).not.toHaveBeenCalled();
    },
  );

  it("keeps extended context available to other keys", async () => {
    await chat(request(sources[0][0], chatInput, ordinaryKey, "cx/gpt-6-sol[1m]"));
    expect(sent().model).toBe("gpt-6-sol");
  });

  it("excludes extended context variants from the Blue model list", async () => {
    const ordinary = { id: "cx/gpt-6-sol", kind: "llm" };
    const models = [ordinary, { ...ordinary, id: ordinary.id + "[1m]" }];
    expect(await filterModelsListForKey(keyAccessForRecord(mocks.keys.get(blueKey)), models)).toEqual([ordinary]);
    expect(await filterModelsListForKey(keyAccessForRecord(mocks.keys.get(ordinaryKey)), models)).toEqual(models);
  });

  it.each(sources)("injects only the policy flag for %s", async (path, route, input) => {
    await route(request(path, input, blueKey));
    expect(sent()).toMatchObject({ access_programs: blueFlag, input: expect.anything() });
    await route(request(path, { ...input, access_programs: { cyber: "daybreak_red", other: true } }, blueKey));
    expect(sent().access_programs).toEqual(blueFlag);
  });

  it.each(sources)("strips a client flag from ordinary and anonymous requests for %s", async (path, route, input) => {
    for (const key of [ordinaryKey, null]) {
      await route(request(path, { ...input, access_programs: blueFlag }, key));
      expect(sent()).not.toHaveProperty("access_programs");
    }
  });

  it("strips the flag for other providers even with same format forwarding", async () => {
    await chat(request(sources[0][0], { ...chatInput, access_programs: blueFlag }, ordinaryKey, "openai/gpt-4o"));
    expect(sent()).toMatchObject(chatInput);
    expect(sent()).not.toHaveProperty("access_programs");
  });

  it("strips a raw body flag and rejects an unsupported internal program", () => {
    const body = new CodexExecutor().transformRequest("gpt-6-sol", {
      input: "hello", access_programs: blueFlag,
    }, true, {}, { accessProgram: "daybreak_red" });
    expect(body).not.toHaveProperty("access_programs");
  });
});

describe("Daybreak Blue upstream rejection", () => {
  it.each([
    { detail: "Daybreak isn't available for this model. Turn off Daybreak or choose another model." },
    { error: { code: "unsupported_access_program" } },
    { code: "access_program_not_enabled" },
  ])("returns 400 without refreshing or cooling down once every account rejects (%j)", async (rejection) => {
    const refresh = vi.spyOn(CodexExecutor.prototype, "refreshCredentials").mockResolvedValue(null);
    mocks.upstream.mockResolvedValueOnce(Response.json(rejection, { status: 403 }));
    const response = await responses(request(sources[1][0], responsesInput, blueKey));
    expect(response.status).toBe(400);
    expect((await response.json()).error.message).toContain("Daybreak Blue is unavailable");
    expect(refresh).not.toHaveBeenCalled();
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
    expect(mocks.observeConnection).not.toHaveBeenCalled();
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(2);
    expect(mocks.upstream).toHaveBeenCalledTimes(1);
  });

  it("keeps the policy on an auth retry and still stops on a Daybreak rejection", async () => {
    const refresh = vi.spyOn(CodexExecutor.prototype, "refreshCredentials")
      .mockResolvedValue({ accessToken: randomUUID() });
    mocks.upstream
      .mockResolvedValueOnce(Response.json({ error: "Forbidden" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "unsupported_access_program" } }, { status: 403 }));
    const response = await chat(request(sources[0][0], chatInput, blueKey));
    expect(response.status).toBe(400);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(mocks.upstream.mock.calls.map(([, options]) => JSON.parse(options.body).access_programs))
      .toEqual([blueFlag, blueFlag]);
    expect(mocks.getProviderCredentials).toHaveBeenCalledTimes(2);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalled();
  });

  it("moves to an enrolled account without locking, then skips the rejecting account", async () => {
    const [denied, enrolled] = connections = [randomUUID(), randomUUID()];
    const auth = (call) => call[1].headers.Authorization ?? call[1].headers.authorization;
    mocks.upstream
      .mockResolvedValueOnce(Response.json({ detail: "The requested Cyber access program is not authorized for this model." }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ error: { message: "fixture stop" } }, { status: 400 }));
    await responses(request(sources[1][0], responsesInput, blueKey));
    expect(mocks.upstream.mock.calls.map(auth)).toEqual([`Bearer token-${denied}`, `Bearer token-${enrolled}`]);
    expect(mocks.markAccountUnavailable).not.toHaveBeenCalledWith(denied, expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything(), expect.anything());

    mocks.upstream.mockClear();
    await responses(request(sources[1][0], responsesInput, blueKey));
    expect(mocks.upstream.mock.calls.map(auth)).toEqual([`Bearer token-${enrolled}`]);

    // Ordinary keys are not affected by the access-program skip list.
    mocks.upstream.mockClear();
    await responses(request(sources[1][0], responsesInput, ordinaryKey));
    expect(mocks.upstream.mock.calls.map(auth)).toEqual([`Bearer token-${denied}`]);
  });
});

describe("Daybreak Blue account selection", () => {
  it.each(sources)("asks for enrolled accounts only for a Blue key on %s", async (path, route, input) => {
    await route(request(path, input, blueKey));
    expect(mocks.getProviderCredentials.mock.calls[0][3].accessProgram).toBe("daybreak_blue");
    mocks.getProviderCredentials.mockClear();
    await route(request(path, input, ordinaryKey));
    expect(mocks.getProviderCredentials.mock.calls[0][3].accessProgram ?? null).toBeNull();
  });
});

describe("Daybreak Blue response proof", () => {
  const reply = (access_programs) => new Response(["response.created", "response.completed"].map((type) =>
    `event: ${type}\ndata: ${JSON.stringify({ type, response: { id: "resp_blue", object: "response", output: [], ...(access_programs && { access_programs }) } })}\n\n`,
  ).join(""), { headers: { "Content-Type": "text/event-stream" } });
  const respond = (upstream, stream) => {
    mocks.upstream.mockResolvedValueOnce(upstream);
    return responses(request(sources[1][0], { ...responsesInput, stream }, blueKey));
  };

  it("keeps the program the provider reported in a streamed response", async () => {
    const text = await (await respond(reply(blueFlag), true)).text();
    expect(text.match(/"access_programs":\{"cyber":"daybreak_blue"\}/g)).toHaveLength(2);
  });

  it("keeps the program the provider reported in a non-streamed response", async () => {
    expect(await (await respond(reply(blueFlag), false)).json()).toMatchObject({ object: "response", access_programs: blueFlag });
    expect((await (await respond(reply({ cyber: "standard" }), false)).json()).access_programs).toEqual({ cyber: "standard" });
  });

  it("never claims a program the provider did not report", async () => {
    expect(await (await respond(reply(null), false)).json()).not.toHaveProperty("access_programs");
  });
});
