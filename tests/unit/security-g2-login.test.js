import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  verify: vi.fn(),
  setCookie: vi.fn(),
}));
vi.mock("next/headers", () => ({ cookies: async () => ({}) }));
vi.mock("@/lib/localDb", () => ({ getSettings: async () => ({ password: "stored", authMode: "both" }) }));
vi.mock("@/lib/auth/dashboardPassword", () => ({
  usesDefaultPassword: async () => false,
  matchesDashboardPassword: mocks.verify,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({ setDashboardAuthCookie: mocks.setCookie }));
vi.mock("@/lib/auth/oidc", () => ({ isOidcConfigured: () => false }));
vi.mock("@/lib/auth/saml.js", () => ({ isSamlConfigured: () => false }));
vi.mock("@/dashboardGuard", () => ({ requireDashboardIngress: async () => null }));
vi.mock("@/lib/observability/audit", () => ({ audit: async () => {} }));

import { POST } from "@/app/api/auth/login/route.js";
import { recordSuccess } from "@/lib/auth/loginLimiter.js";

const login = () => POST(new Request("http://localhost/api/auth/login", {
  method: "POST",
  body: JSON.stringify({ password: "fixture" }),
}));

beforeEach(() => {
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", undefined);
  mocks.verify.mockReset();
  mocks.setCookie.mockReset();
});
afterEach(() => {
  recordSuccess("unknown");
  vi.unstubAllEnvs();
});

it("reserves the remaining attempts before parallel password verification", async () => {
  mocks.verify.mockResolvedValueOnce(false);
  expect((await login()).status).toBe(401);

  let finish;
  const verification = new Promise(resolve => { finish = resolve; });
  mocks.verify.mockReturnValue(verification);
  const pending = Array.from({ length: 4 }, login);
  await vi.waitFor(() => expect(mocks.verify).toHaveBeenCalledTimes(5));

  const blocked = await login();
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBe("1");
  expect(mocks.verify).toHaveBeenCalledTimes(5);
  finish(false);
  expect((await Promise.all(pending)).map(response => response.status).sort()).toEqual([401, 401, 401, 429]);
  const locked = await login();
  expect(locked.status).toBe(429);
  expect(Number(locked.headers.get("retry-after"))).toBeGreaterThan(1);
  expect(mocks.verify).toHaveBeenCalledTimes(5);
});

it("releases a failed verification call and still issues the cookie on success", async () => {
  mocks.verify.mockRejectedValue(new Error("verification service unavailable"));
  for (let i = 0; i < 5; i++) expect((await login()).status).toBe(500);
  mocks.verify.mockResolvedValue(true);
  expect(await (await login()).json()).toEqual({ success: true, mustChangePassword: false });
  expect(mocks.setCookie).toHaveBeenCalledWith({}, expect.any(Request), { role: "admin", mustChangePassword: false }, expect.any(Object));
});
