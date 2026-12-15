import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodexExecutor } from "../../open-sse/executors/codex.js";
import { DefaultExecutor } from "../../open-sse/executors/default.js";
import { GeminiCLIExecutor } from "../../open-sse/executors/gemini-cli.js";
import { VertexExecutor } from "../../open-sse/executors/vertex.js";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), vertexToken: vi.fn() }));
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: mocks.fetch }));
vi.mock("../../open-sse/services/tokenRefresh.js", async (importOriginal) => ({
  ...await importOriginal(),
  refreshVertexToken: mocks.vertexToken,
}));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.fetch.mockImplementation(async () => new Response(null));
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

it("keeps Codex compact routing and session identity on each interleaved request and retry", async () => {
  const executor = new CodexExecutor();
  const base = executor.buildUrl();
  executor.config = { ...executor.config, retry: { 502: { attempts: 1, delayMs: 0 } } };
  const sent = deferred();
  const upstream = deferred();
  mocks.fetch.mockImplementationOnce(() => {
    sent.resolve();
    return upstream.promise;
  });

  const common = { model: "gpt-5.4", stream: false, credentials: { connectionId: "account" } };
  const compactBody = { _compact: true, input: "hello", session_id: "compact-session" };
  const compact = executor.execute({ ...common, body: compactBody });
  await sent.promise;
  try {
    await executor.execute({ ...common, body: { input: "hello", session_id: "regular-session" } });
  } finally {
    upstream.resolve(new Response(null, { status: 502 }));
  }
  await compact;
  // The caller may run execute again after refreshing the account.
  await executor.execute({ ...common, body: compactBody });

  expect(mocks.fetch.mock.calls.map(([url, { headers, body }]) => {
    const payload = JSON.parse(body);
    expect(payload).not.toHaveProperty("_compact");
    return [url, headers.session_id, payload.prompt_cache_key];
  })).toEqual([
    [`${base}/compact`, "compact-session", "compact-session"],
    [base, "regular-session", "regular-session"],
    [`${base}/compact`, "compact-session", "compact-session"],
    [`${base}/compact`, "compact-session", "compact-session"],
  ]);
});

describe("Gemini CLI project binding", () => {
  const model = "gemini-2.5-pro";
  const request = { contents: [] };
  const native = { model, project: "caller-project", request };

  it("overrides a native envelope project with the connection project", async () => {
    const executor = new GeminiCLIExecutor();
    await executor.execute({ model, body: native, stream: false, credentials: { projectId: "connection-project" } });
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ ...native, project: "connection-project" });
  });

  it("wraps a raw request with the provider-specific project", () => {
    expect(new GeminiCLIExecutor().transformRequest(model, request, false, {
      providerSpecificData: { projectId: "provider-project" },
    })).toEqual({ model, project: "provider-project", request });
  });

  it("drops the client project when the connection has no project", () => {
    const body = new GeminiCLIExecutor().transformRequest(model, native, false, {});
    expect(JSON.parse(JSON.stringify(body))).not.toHaveProperty("project");
  });
});

describe.each([
  { name: "Gemini", executor: new DefaultExecutor("gemini") },
  { name: "Vertex", executor: new VertexExecutor() },
])("$name model URL", ({ executor }) => {
  it.each(["model/name", "model?option", "model#fragment", "..", "model%2fpart", "model\\part", "model\n"])(
    "rejects %j with 400 before dispatch",
    async (model) => {
      const { response } = await executor.execute({ model, stream: false, body: {}, credentials: {} });
      expect(response.status).toBe(400);
      expect((await response.json()).error.message).toContain("single model name");
      expect(mocks.fetch).not.toHaveBeenCalled();
    },
  );

  it.each([["gemini-2.5-pro", "gemini-2.5-pro"], ["gemini-2.5-pro@001", "gemini-2.5-pro%40001"]])(
    "keeps %s in one path segment",
    (model, encoded) => {
      const url = new URL(executor.buildUrl(model, true, 0, {}));
      expect(url.pathname.endsWith(`/models/${encoded}:streamGenerateContent`)).toBe(true);
      expect(url.searchParams.get("alt")).toBe("sse");
    },
  );
});

it("rejects an invalid Vertex model before minting a service account token", async () => {
  const { response } = await new VertexExecutor().execute({
    model: "model/name", body: {}, stream: false,
    credentials: { apiKey: JSON.stringify({ type: "service_account", client_email: "account", private_key: "fixture", project_id: "project" }) },
  });
  expect(response.status).toBe(400);
  expect(mocks.vertexToken).not.toHaveBeenCalled();
  expect(mocks.fetch).not.toHaveBeenCalled();
});
