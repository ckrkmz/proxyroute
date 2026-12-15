import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  admitApiKey: vi.fn(),
  validateApiKey: vi.fn(),
  getSession: vi.fn(),
}));
vi.mock("@/lib/localDb", () => ({
  getSettings: mocks.getSettings,
  validateApiKey: mocks.validateApiKey,
  admitApiKey: mocks.admitApiKey,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({ getDashboardAuthSession: mocks.getSession }));
vi.mock("@/shared/utils/machineId", () => ({ getConsistentMachineId: async () => "cli-fixture" }));

import { dashboardRole, proxy, requireDashboardIngress } from "@/dashboardGuard";

const peer = {
  "x-pr-peer-token": "peer-fixture",
  "x-pr-socket-ip": "::1",
  "x-pr-real-ip": "::1",
};

function request(path, { host, method = "GET", headers = {} } = {}) {
  return new NextRequest(`http://${host || "localhost"}${path}`, {
    method,
    headers: { ...(host && { host }), ...headers },
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", peer["x-pr-peer-token"]);
  vi.stubEnv("TRUSTED_PROXIES", "");
  vi.stubEnv("NEXT_PUBLIC_BASE_URL", undefined);
  vi.stubEnv("BASE_URL", undefined);
  mocks.getSettings.mockResolvedValue({ requireLogin: true });
});
afterEach(() => vi.unstubAllEnvs());

it("rejects a direct loopback dashboard write with an unapproved Host even if Origin matches", async () => {
  const host = "unapproved.example.test";
  const req = request("/api/keys", { host, method: "POST", headers: { ...peer, origin: `http://${host}` } });
  expect((await requireDashboardIngress(req, { tunnelDashboardAccess: false })).status).toBe(403);
  expect((await proxy(req)).status).toBe(403);
  expect((await proxy(request("/v1/models", { host, headers: peer }))).status).toBe(403);
});

it("requires an approved Host for dashboard access when login is disabled", async () => {
  mocks.getSettings.mockResolvedValue({ requireLogin: false });
  for (const host of ["unapproved.example.test", undefined]) {
    const req = request("/api/settings", { host });
    expect((await proxy(req)).status).toBe(403);
    expect(await dashboardRole(req)).toBeNull();
    expect((await proxy(request("/dashboard", { host }))).status).toBe(403);
  }
});

it.each(["localhost:8080", "tools.localhost", "127.0.0.1:8080", "[::1]:8080"])(
  "allows loopback dashboard Host %s when login is disabled",
  async host => {
    mocks.getSettings.mockResolvedValue({ requireLogin: false });
    const req = request("/api/settings", { host, headers: peer });
    expect((await proxy(req)).headers.get("x-middleware-next")).toBe("1");
    expect(await dashboardRole(req)).toBe("admin");
  }
);

it("allows explicitly configured Host and preserves trusted proxy login", async () => {
  const host = "dashboard.example.test";
  vi.stubEnv("BASE_URL", `https://${host}`);
  mocks.getSettings.mockResolvedValue({ requireLogin: false });

  const proxied = {
    ...peer,
    "x-pr-via-proxy": "1",
    "x-forwarded-host": host,
    "x-forwarded-proto": "https",
    origin: `https://${host}`,
  };
  expect((await proxy(request("/api/settings", { host: "localhost", method: "POST", headers: proxied }))).headers.get("x-middleware-next")).toBe("1");

  vi.stubEnv("BASE_URL", undefined);
  mocks.getSettings.mockResolvedValue({ requireLogin: true });
  mocks.getSession.mockResolvedValue({ role: "admin" });
  expect((await proxy(request("/api/settings", {
    host: "localhost",
    method: "POST",
    headers: { ...proxied, cookie: "auth_token=session-fixture" },
  }))).headers.get("x-middleware-next")).toBe("1");
});

it.each([
  ["GET", "/v1/models", "/api/v1/models"],
  ["HEAD", "/v1/v1/models/image", "/api/v1/models/image"],
  ["GET", "/api/v1/models/provider/model", "/api/v1/models/provider/model"],
  ["GET", "/v1/audio/voices", "/api/v1/audio/voices"],
  ["GET", "/v1/videos/job", "/api/v1/videos/job"],
  ["GET", "/v1/videos/job%2Fid", "/api/v1/videos/job%2Fid"],
])("charges the shared request limiter for %s %s", async (method, path, target) => {
  mocks.admitApiKey.mockResolvedValue({ status: 429, retryAfter: 12, windows: ["minute"] });
  const response = await proxy(request(path, { method, headers: { authorization: "Bearer fixture" } }));
  expect(mocks.admitApiKey).toHaveBeenCalledWith("fixture", target, true);
  expect(mocks.validateApiKey).not.toHaveBeenCalled();
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("12");
});

it.each(["/v1/models/info", "/v1beta/models"])("keeps static catalog metadata at %s unmetered", async path => {
  mocks.validateApiKey.mockResolvedValue(true);
  const response = await proxy(request(path, { headers: { authorization: "Bearer fixture" } }));
  expect(response.headers.get("x-middleware-next")).toBe("1");
  expect(mocks.admitApiKey).not.toHaveBeenCalled();
});
