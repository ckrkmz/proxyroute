/**
 * Unit tests for the app-side video handler (src/sse/handlers/videoGeneration.js)
 *
 * Covers:
 *  - `xai/` model prefix stripping before the body is forwarded upstream
 *  - byte-exact forwarding when no prefix rewrite is needed
 *  - multi-account selection (preferred connection id, rotation on 401)
 *  - NO rotation on 5xx creation errors (a job may already exist upstream)
 *  - connection id surfaced via x-proxyroute-connection-id
 *  - GET polling pinned to the stored account, no rotation
 *  - refresh failure recorded via markAccountUnavailable (dashboard re-auth signal)
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const authMocks = vi.hoisted(() => ({
  getProviderCredentials: vi.fn(),
  markAccountUnavailable: vi.fn(async () => ({ shouldFallback: true, cooldownMs: 0 })),
  clearAccountError: vi.fn(async () => {}),
}));
const jobs = vi.hoisted(() => ({ recordVideoJob: vi.fn(), getOwnedVideoJob: vi.fn() }));
const readRequestKey = vi.hoisted(() => vi.fn());
vi.mock("@/sse/services/requestKey.js", () => ({ readRequestKey }));
vi.mock("@/lib/db/repos/videoJobsRepo.js", () => jobs);
vi.mock("@/lib/db/repos/combosRepo.js", () => ({ getCombos: async () => [] }));
const tokenMocks = vi.hoisted(() => ({
  checkAndRefreshToken: vi.fn(async (_p, creds) => creds),
  updateProviderCredentials: vi.fn(async () => {}),
}));

vi.mock("@/sse/services/auth.js", () => authMocks);
vi.mock("@/sse/services/tokenRefresh.js", () => tokenMocks);
vi.mock("@/lib/localDb", () => ({
  getSettings: vi.fn(async () => ({ requireApiKey: false })),
  getComboByName: vi.fn(async () => null),
  getModelAliases: vi.fn(async () => ({})),
  getProviderNodes: vi.fn(async () => []),
}));
vi.mock("@/sse/utils/logger.js", () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

import { handleVideoCreate, handleVideoGet } from "@/sse/handlers/videoGeneration.js";

const originalFetch = global.fetch;
const keyHeaders = { "x-api-key": "fixture-key" };
const owner = { id: "owner", isActive: true };
const job = { provider: "xai", model: "grok-imagine-video", connectionId: "conn-5" };
const pollRequest = (headers = keyHeaders) => new Request("https://router.example.test/v1/videos/req-1?provider=vertex", { headers });

const jsonResponse = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const makeRequest = (body, { headers = {}, contentType = "application/json" } = {}) =>
  new Request("http://localhost/v1/videos/generations", {
    method: "POST",
  headers: { "Content-Type": contentType, ...keyHeaders, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

const account = (overrides = {}) => ({
  connectionId: "conn-1",
  accessToken: "tok-1",
  refreshToken: "ref-1",
  authType: "oauth",
  ...overrides,
});

beforeEach(() => {
  global.fetch = vi.fn();
  authMocks.getProviderCredentials.mockReset();
  authMocks.markAccountUnavailable.mockClear();
  authMocks.clearAccountError.mockClear();
  tokenMocks.checkAndRefreshToken.mockClear();
  readRequestKey.mockReset().mockResolvedValue(owner);
  jobs.recordVideoJob.mockReset().mockResolvedValue(true);
  jobs.getOwnedVideoJob.mockReset().mockImplementation(async (_id, keyId) => keyId === owner.id ? job : null);
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe("handleVideoCreate", () => {
  it("strips the xai/ prefix from model before forwarding", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account());
    global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "r1" }));

    const res = await handleVideoCreate(
      makeRequest({ model: "xai/grok-imagine-video", prompt: "a cat" }),
      "generations"
    );

    expect(res.status).toBe(200);
    const forwarded = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(forwarded.model).toBe("grok-imagine-video");
    expect(forwarded.prompt).toBe("a cat");
    expect(jobs.recordVideoJob).toHaveBeenCalledExactlyOnceWith({
      requestId: "r1", apiKeyId: owner.id, provider: "xai", model: "grok-imagine-video", connectionId: "conn-1",
    });
  });

  it("forwards the original raw JSON bytes when no rewrite is needed", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account());
    global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "r1" }));

    // Odd spacing survives only if we forward the raw string untouched
    const raw = '{ "model" : "grok-imagine-video",  "prompt" : "spaced" }';
    await handleVideoCreate(makeRequest(raw), "generations");

    expect(global.fetch.mock.calls[0][1].body).toBe(raw);
  });

  it("scopes upstream idempotency to the submitting key on shared connections", async () => {
    authMocks.getProviderCredentials.mockResolvedValue(account());
    const submit = (id) => {
      readRequestKey.mockResolvedValueOnce({ ...owner, id });
      global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "fixture" }));
      return handleVideoCreate(makeRequest({ prompt: "sample" }, {
        headers: { "idempotency-key": "client-retry" },
      }), "generations");
    };
    for (const id of ["owner", "owner", "other"]) expect((await submit(id)).status).toBe(200);
    const [first, retry, other] = global.fetch.mock.calls.map(([, init]) => init.headers["Idempotency-Key"]);
    expect(first).toBeTruthy();
    expect(retry).toBe(first);
    expect(other).not.toBe(first);
  });

  it("strips a client access program from JSON and multipart bodies", async () => {
    const flag = { cyber: "daybreak_blue" };
    const form = new FormData();
    form.set("prompt", "hello");
    form.set("access_programs", JSON.stringify(flag));
    const multipart = new Request("data:/v1/videos/generations", { method: "POST", body: form, headers: keyHeaders });
    for (const request of [makeRequest({ prompt: "hello", access_programs: flag }), multipart]) {
      authMocks.getProviderCredentials.mockResolvedValueOnce(account());
      global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "fixture" }));
      expect((await handleVideoCreate(request, "generations")).status).toBe(200);
      const { body, headers } = global.fetch.mock.calls.at(-1)[1];
      const forwarded = new Response(body, { headers });
      if (request === multipart) {
        const values = await forwarded.formData();
        expect(values.get("prompt")).toBe("hello");
        expect(values.has("access_programs")).toBe(false);
      } else {
        expect(await forwarded.json()).toEqual({ prompt: "hello" });
      }
    }
  });

  it("rejects providers without video support", async () => {
    const res = await handleVideoCreate(
      makeRequest({ model: "openai/sora-alike", prompt: "x" }),
      "generations"
    );
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("does not support video generation");
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("returns the serving connection id in x-proxyroute-connection-id", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account({ connectionId: "conn-77" }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "r1" }));

    const res = await handleVideoCreate(makeRequest({ prompt: "x" }), "generations");
    expect(res.headers.get("x-proxyroute-connection-id")).toBe("conn-77");
    expect(await res.json()).toEqual({ request_id: "r1" });
  });

  it("honors preferred x-connection-id when selecting the account", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account());
    global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "r1" }));

    await handleVideoCreate(
      makeRequest({ prompt: "x" }, { headers: { "x-connection-id": "conn-9" } }),
      "generations"
    );

    expect(authMocks.getProviderCredentials).toHaveBeenCalledWith(
      "xai", expect.anything(), null, expect.objectContaining({ preferredConnectionId: "conn-9" })
    );
  });

  it("rotates to the next account on 401 (auth errors cannot have created a job)", async () => {
    authMocks.getProviderCredentials
      .mockResolvedValueOnce(account({ connectionId: "conn-1", refreshToken: null }))
      .mockResolvedValueOnce(account({ connectionId: "conn-2", accessToken: "tok-2", refreshToken: null }));
    global.fetch
      .mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401))
      .mockResolvedValueOnce(jsonResponse({ request_id: "r2" }));

    const res = await handleVideoCreate(makeRequest({ prompt: "x" }), "generations");

    expect(res.status).toBe(200);
    expect(res.headers.get("x-proxyroute-connection-id")).toBe("conn-2");
    expect(authMocks.markAccountUnavailable).toHaveBeenCalledWith(
      "conn-1", 401, expect.any(String), "xai", null
    );
  });

  it("does NOT rotate accounts on a 500 creation error (job may exist upstream)", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account({ refreshToken: null }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ error: "boom" }, 500));

    const res = await handleVideoCreate(makeRequest({ prompt: "x" }), "generations");

    expect(res.status).toBe(500);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(authMocks.getProviderCredentials).toHaveBeenCalledTimes(1);
  });

  it("forwards multipart bodies byte-exact with default xai provider", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account());
    global.fetch.mockResolvedValueOnce(jsonResponse({ request_id: "r-mp" }));

    const boundary = "----handlerBoundary";
    const raw = `--${boundary}\r\nContent-Disposition: form-data; name="prompt"\r\n\r\nedit\r\n--${boundary}--\r\n`;
    const req = new Request("http://localhost/v1/videos/edits", {
      method: "POST",
      headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, ...keyHeaders },
      body: raw,
    });

    const res = await handleVideoCreate(req, "edits");
    expect(res.status).toBe(200);

    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe("https://api.x.ai/v1/videos/edits");
    expect(Buffer.from(init.body).toString()).toBe(raw);
    expect(init.headers["Content-Type"]).toContain(boundary);
  });

  it("returns 400 when no credentials are connected", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(null);
    const res = await handleVideoCreate(makeRequest({ prompt: "x" }), "generations");
    expect(res.status).toBe(400);
    expect(await res.text()).toContain("No credentials for provider: xai");
  });

  it("returns 400 on invalid JSON", async () => {
    const res = await handleVideoCreate(makeRequest("{not json"), "generations");
    expect(res.status).toBe(400);
  });
});

describe("handleVideoGet", () => {
  it("polls the stored provider and account regardless of client routing hints", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account({ connectionId: "conn-5" }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ status: "pending", progress: 42 }));

    const req = pollRequest({ ...keyHeaders, "x-connection-id": "different-account" });
    const res = await handleVideoGet(req, "req-1");

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "pending", progress: 42 });
    expect(authMocks.getProviderCredentials).toHaveBeenCalledWith(
      "xai", null, job.model, { preferredConnectionId: job.connectionId, requirePreferredConnection: true }
    );
    expect(global.fetch.mock.calls[0][0]).toBe("https://api.x.ai/v1/videos/req-1");
  });

  it("records the failure when polling hits a terminal auth error", async () => {
    authMocks.getProviderCredentials.mockResolvedValueOnce(account({ connectionId: job.connectionId, refreshToken: null }));
    global.fetch.mockResolvedValueOnce(jsonResponse({ error: "unauthorized" }, 401));

    const res = await handleVideoGet(pollRequest(), "req-1");

    expect(res.status).toBe(401);
    expect(authMocks.markAccountUnavailable).toHaveBeenCalled();
  });

  it("returns the same 404 for another key's job and an unknown job", async () => {
    readRequestKey.mockResolvedValueOnce({ ...owner, id: "other" });
    const foreign = await handleVideoGet(pollRequest(), "req-1");
    jobs.getOwnedVideoJob.mockResolvedValueOnce(null);
    const unknown = await handleVideoGet(pollRequest(), "missing");
    expect(foreign.status).toBe(404);
    expect(unknown.status).toBe(404);
    expect(await foreign.text()).toBe(await unknown.text());
    expect(authMocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("rechecks the current owner's model permissions before using credentials", async () => {
    readRequestKey.mockResolvedValueOnce({ ...owner, access: { restricted: true, allow: [] } });
    expect((await handleVideoGet(pollRequest(), "req-1")).status).toBe(403);
    expect(authMocks.getProviderCredentials).not.toHaveBeenCalled();
  });

  it("requires a key and never polls a substitute connection", async () => {
    expect((await handleVideoGet(pollRequest({}), "req-1")).status).toBe(401);
    authMocks.getProviderCredentials.mockResolvedValueOnce(account());
    expect((await handleVideoGet(pollRequest(), "req-1")).ok).toBe(false);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
