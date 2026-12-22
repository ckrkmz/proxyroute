import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

const mocks = vi.hoisted(() => ({
  nextResponse: Symbol("next"),
  jsonResponse: vi.fn((body, init) => ({
    status: init?.status || 200,
    body,
  })),
  getSettings: vi.fn(),
  validateApiKey: vi.fn(),
  admitApiKey: vi.fn(),
  getConsistentMachineId: vi.fn(),
  getDashboardAuthSession: vi.fn(),
}));

vi.mock("next/server", () => ({
  NextResponse: {
    next: vi.fn(() => mocks.nextResponse),
    json: mocks.jsonResponse,
    redirect: vi.fn((url) => ({ status: 307, url })),
  },
}));

vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
  admitApiKey: mocks.admitApiKey,
}));

vi.mock("@/shared/utils/machineId", () => ({
  getConsistentMachineId: mocks.getConsistentMachineId,
}));

vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: mocks.getDashboardAuthSession,
}));

const { proxy, __test__ } = await import("../../src/dashboardGuard.js");

const PEER_TOKEN = "peer-token-fixture";

function request(pathname, headers = {}) {
  const normalizedHeaders = new Headers(headers);
  return {
    nextUrl: { pathname, searchParams: new URL(`http://localhost${pathname}`).searchParams },
    headers: normalizedHeaders,
    cookies: { get: vi.fn(() => undefined) },
    url: `http://localhost${pathname}`,
  };
}

// A request that actually came through custom-server.js: peer IP stamped from the TCP
// socket and proven by the per-process secret.
function localRequest(pathname, headers = {}) {
  return request(pathname, { host: "localhost", "x-pr-peer-token": PEER_TOKEN, "x-pr-real-ip": "127.0.0.1", ...headers });
}

describe("dashboard guard public LLM API access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PROXYROUTE_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.getDashboardAuthSession.mockResolvedValue(null);
  });

  it("allows loopback public LLM API without API key", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", { host: "localhost:20128" }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("rejects remote Host-spoof when real peer IP is non-loopback", async () => {
    const response = await proxy(localRequest("/v1/chat/completions", {
      host: "localhost",
      "x-pr-real-ip": "10.204.111.34",
    }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("allows a direct loopback request to the Host configured in settings", async () => {
    const baseUrl = "http://router.example.test:20128";
    mocks.getSettings.mockResolvedValue({ requireLogin: true, baseUrl });
    const response = await proxy(localRequest("/v1/chat/completions", {
      host: new URL(baseUrl).host,
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("rejects remote rewritten public LLM API without API key", async () => {
    const response = await proxy(request("/api/v1/chat/completions", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("allows loopback rewritten public LLM API without API key", async () => {
    const response = await proxy(localRequest("/api/v1/chat/completions", { host: "localhost:20128" }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).not.toHaveBeenCalled();
  });

  it("rejects remote beta public LLM API without API key", async () => {
    const response = await proxy(request("/v1beta/models", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("rejects remote rewritten beta public LLM API without API key", async () => {
    const response = await proxy(request("/api/v1beta/models", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("rejects remote codex rewrite without API key", async () => {
    const response = await proxy(request("/codex/x", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it("rejects remote /responses rewrite without API key", async () => {
    const response = await proxy(request("/responses", { host: "router.example.com" }));

    expect(response.status).toBe(401);
    expect(response.body.error).toBe("API key required for remote API access");
  });

  it.each(["/systemone", "/v1/systemone", "/api/v1/systemone"])("requires a key for a remote POST to %s", async pathname => {
    const response = await proxy({ ...request(pathname), method: "POST" });
    expect(response).toMatchObject({ status: 401, body: { error: "API key required for remote API access" } });
    expect(await proxy({ ...localRequest(pathname), method: "POST" })).toBe(mocks.nextResponse);
  });

  it.each([
    ["/systemone", "/api/v1/systemone"],
    ["/responses", "/api/v1/responses"],
    ["/codex/client", "/api/v1/responses"],
    ["/v1/v1/chat/completions", "/api/v1/chat/completions"],
  ])("uses target policy for POST %s", async (alias, target) => {
    mocks.admitApiKey.mockResolvedValueOnce({ status: 403 });
    const response = await proxy({ ...request(alias, { authorization: "Bearer fixture" }), method: "POST" });
    expect(response.status).toBe(403);
    expect(mocks.admitApiKey).toHaveBeenCalledWith("fixture", target, true);
  });

  it("allows remote /responses rewrite with a valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/responses", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote codex rewrite with valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/codex/x", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote public LLM API with valid bearer API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/api/v1/chat/completions", {
      host: "router.example.com",
      authorization: "Bearer sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote public LLM API with valid x-api-key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1/web/fetch", {
      host: "router.example.com",
      "x-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote rewritten beta public LLM API with valid API key", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/api/v1beta/models", {
      host: "router.example.com",
      "x-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote beta public LLM API with valid Google API key header", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1beta/models", {
      host: "router.example.com",
      "x-goog-api-key": "sk-valid",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });

  it("allows remote beta public LLM API with valid Google key query parameter", async () => {
    mocks.validateApiKey.mockResolvedValue(true);

    const response = await proxy(request("/v1beta/models?key=sk-valid", {
      host: "router.example.com",
    }));

    expect(response).toBe(mocks.nextResponse);
    expect(mocks.validateApiKey).toHaveBeenCalledWith("sk-valid");
  });
});

describe("dashboard write origins", () => {
  const origin = "https://router.example.test";
  const sibling = "https://other.example.test";
  function write(pathname, headers = {}, withSession = true) {
    return {
      ...request(pathname, { host: new URL(origin).host, ...headers }),
      method: "POST",
      url: `${origin}${pathname}`,
      ...(withSession && { cookies: { get: (name) => name === "auth_token" ? { value: "session-cookie" } : undefined } }),
    };
  }
  beforeEach(() => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", undefined);
    vi.stubEnv("PROXYROUTE_PEER_TOKEN", PEER_TOKEN);
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.getDashboardAuthSession.mockResolvedValue({ role: "admin" });
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [{ origin: sibling }, 403],
    [{}, 403],
    [{ origin }, 200],
    [{ referer: `${origin}/dashboard` }, 200],
    [{ origin: "null", referer: `${origin}/dashboard` }, 403],
    [{ origin: sibling, "x-forwarded-host": new URL(sibling).host, "x-forwarded-proto": "https" }, 403],
  ])("checks Origin or Referer for a POST with a session (%j)", async (headers, status) => {
    const result = await proxy(write("/api/auth/sessions/revoke", headers));
    if (status === 200) expect(result).toBe(mocks.nextResponse);
    else expect(result).toMatchObject({ status, body: { error: "Invalid dashboard request origin" } });
  });

  it.each([
    [{ origin: sibling }, 403],
    [{ referer: `${sibling}/form` }, 403],
    [{ origin: "null" }, 403],
    [{}, 200],
    [{ origin }, 200],
    [{ referer: `${origin}/dashboard` }, 200],
  ])("checks browser POSTs and allows scripts when login is disabled (%j)", async (headers, status) => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false, baseUrl: origin });
    const result = await proxy(write("/api/keys", headers, false));
    if (status === 200) expect(result).toBe(mocks.nextResponse);
    else expect(result).toMatchObject({ status, body: { error: "Invalid dashboard request origin" } });
  });

  it.each([
    [{ "x-pr-via-proxy": "1", "x-pr-socket-ip": "10.0.0.6", "x-pr-real-ip": "10.0.0.6" }, /does not trust the reverse proxy yet/],
    [{ "x-pr-via-proxy": "1", "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "203.0.113.4", "x-forwarded-proto": "http" }, /does not report HTTPS/],
    [{ host: "127.0.0.1:20128", "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "127.0.0.1" }, /does not forward the original host/],
    [{ "x-pr-via-proxy": "1", "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "203.0.113.4", "x-forwarded-proto": "https",
      origin: sibling }, /^Invalid dashboard request origin$/],
  ])("explains a sign-in refused because of a proxy setting (%j)", async (headers, message) => {
    const attempt = write("/api/auth/login", { origin, "x-pr-peer-token": PEER_TOKEN, ...headers }, false);
    const result = await proxy(attempt);
    expect(result.status).toBe(403);
    expect(result.body.error).toMatch(message);
    expect(result.body.error).not.toContain("10.0.0.6");
  });

  it("still requires a credential for version updates when login is disabled", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false, baseUrl: origin });
    expect(await proxy(write("/api/version/update", { origin }, false))).toMatchObject({ status: 401 });
  });

  it("accepts the configured public origin and same-origin login", async () => {
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", `${sibling}/`);
    expect(await proxy(write("/api/auth/login", { origin }))).toBe(mocks.nextResponse);
    expect(await proxy(write("/api/version/update", { origin: sibling }))).toBe(mocks.nextResponse);
  });

  it("uses forwarded origin metadata only for a trusted proxy peer", async () => {
    const loopbackPeer = localRequest("/").headers.get("x-pr-real-ip");
    expect(await proxy(write("/api/version/update", {
      origin: sibling, "x-pr-peer-token": PEER_TOKEN, "x-pr-socket-ip": loopbackPeer,
      "x-forwarded-host": new URL(sibling).host, "x-forwarded-proto": "https",
    }))).toBe(mocks.nextResponse);
  });

  it.each(["/v1/chat/completions", "/api/v1/chat/completions", "/responses"])("keeps keyed gateway POST %s independent of the cookie origin", async path => {
    mocks.admitApiKey.mockResolvedValueOnce({ status: 200 });
    expect(await proxy(write(path, { origin: sibling, authorization: "Bearer fixture" }))).toBe(mocks.nextResponse);
  });

  it("allows an independently authenticated CLI and the cross-site SAML POST", async () => {
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    expect(await proxy(write("/api/version/update", { "x-pr-cli-token": "cli-token" }))).toBe(mocks.nextResponse);
    expect(await proxy(write("/api/auth/saml/acs", { origin: sibling }))).toBe(mocks.nextResponse);
  });
});

describe("dashboard tunnel ingress", () => {
  const proxied = (pathname, headers) => localRequest(pathname, {
    host: "localhost",
    "x-pr-via-proxy": "1",
    ...headers,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PROXYROUTE_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: false, tunnelDashboardAccess: false });
  });

  it.each([
    ["GET", "/dashboard"], ["GET", "/login"], ["GET", "/api/settings"],
    ["POST", "/api/settings"], ["POST", "/api/keys"], ["POST", "/api/auth/login"],
    ["GET", "/api/settings/require-login"], ["GET", "/api/auth/oidc/callback"],
  ])("blocks tunneled %s %s even when login is off", async (method, pathname) => {
    expect(await proxy({ ...proxied(pathname), method })).toMatchObject({
      status: 403, body: { error: "Dashboard access through a tunnel or proxy is disabled" },
    });
    expect(await proxy({ ...localRequest(pathname), method })).toBe(mocks.nextResponse);
  });

  it("blocks a tunneled admin session before processing its role", async () => {
    mocks.getDashboardAuthSession.mockResolvedValueOnce({ role: "admin" });
    const req = proxied("/api/keys");
    req.cookies.get.mockReturnValue({ value: "session-fixture" });
    expect((await proxy(req)).status).toBe(403);
    expect(mocks.getDashboardAuthSession).not.toHaveBeenCalled();
    expect(await proxy({ ...localRequest("/api/keys"), cookies: req.cookies })).toBe(mocks.nextResponse);
  });

  it("preserves health and keyed inference through the tunnel", async () => {
    expect(await proxy(proxied("/api/health"))).toBe(mocks.nextResponse);
    expect((await proxy(proxied("/v1/models"))).status).toBe(401);
    mocks.admitApiKey.mockResolvedValueOnce({ status: 200 });
    expect(await proxy({ ...proxied("/v1/models", { authorization: "Bearer fixture" }), method: "GET" })).toBe(mocks.nextResponse);
    expect(mocks.admitApiKey).toHaveBeenCalledWith("fixture", "/api/v1/models", true);
  });

  it("allows dashboard requests over the tunnel when enabled", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false, tunnelDashboardAccess: true });
    expect(await proxy(proxied("/api/settings"))).toBe(mocks.nextResponse);
  });
});

describe("dashboard guard local-only access", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PROXYROUTE_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getConsistentMachineId.mockResolvedValue("cli-token");
    mocks.getDashboardAuthSession.mockResolvedValue(null);
  });

  it("rejects local-only route from non-loopback host without CLI token", async () => {
    const response = await proxy(request("/api/mcp/filesystem/sse", {
      host: "router.example.com",
    }));

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Local only: CLI token required");
  });

  it("rejects local-only route on loopback when requireLogin=true and no JWT", async () => {
    const response = await proxy(localRequest("/api/mcp/filesystem/sse", {
      host: "localhost:20128",
      origin: "http://localhost:20128",
    }));

    expect(response.status).toBe(403);
    expect(response.body.error).toBe("Local only: CLI token required");
  });

  it("allows local-only route on loopback when requireLogin=false", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(localRequest("/api/cli-tools/antigravity-mitm", {
      host: "localhost:20128",
      origin: "http://localhost:20128",
    }));

    expect(response).toBe(mocks.nextResponse);
  });

  it("rejects local-only route from tunnel host even when requireLogin=false", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(request("/api/cli-tools/antigravity-mitm", {
      host: "router.example.com",
    }));

    expect(response.status).toBe(403);
  });

  it("rejects local-only route when Origin is non-loopback (CSRF block)", async () => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });

    const response = await proxy(localRequest("/api/cli-tools/antigravity-mitm", {
      host: "localhost:20128",
      origin: "http://evil.example.com",
    }));

    expect(response.status).toBe(403);
  });

  it("allows local-only route with valid CLI token", async () => {
    const response = await proxy(request("/api/mcp/filesystem/sse", {
      host: "router.example.com",
      "x-pr-cli-token": "cli-token",
    }));

    expect(response).toBe(mocks.nextResponse);
  });
});

describe("dashboard guard helpers", () => {
  it("extracts bearer API keys before x-api-key", () => {
    const apiRequest = request("/v1/chat/completions", {
      authorization: "Bearer bearer-key",
      "x-api-key": "header-key",
    });

    expect(__test__.extractApiKey(apiRequest)).toBe("bearer-key");
  });

  it("extracts Google API keys after x-api-key", () => {
    const apiRequest = request("/v1beta/models?key=query-key", {
      "x-api-key": "header-key",
      "x-goog-api-key": "google-key",
    });

    expect(__test__.extractApiKey(apiRequest)).toBe("header-key");
  });
});

describe("dashboard guard CORS preflight on the public LLM API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PROXYROUTE_PEER_TOKEN = PEER_TOKEN;
    mocks.getSettings.mockResolvedValue({ requireLogin: true });
    mocks.validateApiKey.mockResolvedValue(false);
    mocks.getDashboardAuthSession.mockResolvedValue(null);
  });

  it.each(["/v1/chat/completions", "/api/v1/messages", "/v1beta/models", "/responses", "/codex/x"])(
    "lets a remote keyless OPTIONS preflight for %s reach the route's CORS handler", async pathname => {
      const response = await proxy({
        ...request(pathname, { host: "router.example.com", origin: "https://app.example.com", "access-control-request-method": "POST" }),
        method: "OPTIONS",
      });
      expect(response).toBe(mocks.nextResponse);
      expect(mocks.admitApiKey).not.toHaveBeenCalled();
    });

  it.each(["GET", "POST"])("still requires a key for a remote keyless %s", async method => {
    const response = await proxy({ ...request("/v1/chat/completions", { host: "router.example.com" }), method });
    expect(response).toMatchObject({ status: 401, body: { error: "API key required for remote API access" } });
  });

  it("does not treat OPTIONS on dashboard APIs as a public preflight", async () => {
    const response = await proxy({ ...request("/api/settings", { host: "router.example.com" }), method: "OPTIONS" });
    expect(response).not.toBe(mocks.nextResponse);
  });
});
