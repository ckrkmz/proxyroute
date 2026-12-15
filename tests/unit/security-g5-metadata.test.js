import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  getSettings: vi.fn(), updateSettings: vi.fn(), getProviderConnections: vi.fn(),
  getProxyPoolById: vi.fn(), getProxyPools: vi.fn(), updateProxyPool: vi.fn(), testProxyUrl: vi.fn(),
}));
vi.mock("@/lib/localDb", () => fake);
vi.mock("@/models", () => fake);
vi.mock("@/dashboardGuard", () => ({ requireDashboardAdmin: vi.fn() }));
vi.mock("@/lib/observability/audit", () => ({ audit: vi.fn(), auditActor: vi.fn() }));
vi.mock("@/lib/oauth/providers", () => ({ backfillCodexEmails: vi.fn() }));
vi.mock("@/lib/network/proxyTest", () => ({ testProxyUrl: fake.testProxyUrl }));

import * as settingsApi from "@/app/api/settings/route.js";
import * as overridesApi from "@/app/api/providers/[id]/overrides/route.js";
import { GET as client } from "@/app/api/providers/client/route.js";
import { GET as pools, POST as createPool } from "@/app/api/proxy-pools/route.js";
import * as poolApi from "@/app/api/proxy-pools/[id]/route.js";
import { POST as proxyTest } from "@/app/api/settings/proxy-test/route.js";

const password = crypto.randomUUID();
const user = crypto.randomUUID();
const proxy = `http://${user}:${password}@proxy.example.test:8181`;
const mask = "http://***:***@proxy.example.test:8181/";
const headroom = `https://${user}:${password}@headroom.example.test/`;
const customHeader = crypto.randomUUID();
const context = (id) => ({ params: Promise.resolve({ id }) });
const request = (method = "GET", body) => new Request("http://router.example.test/api", {
  method, body: body === undefined ? undefined : JSON.stringify(body),
});
const data = async (response) => {
  expect(response.ok).toBe(true);
  const raw = await response.text();
  for (const secret of [password, user, customHeader]) expect(raw).not.toContain(secret);
  return JSON.parse(raw);
};
let settings, pool;
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("PROXYROUTE_PROXY_MANAGED", "");
  settings = {
    outboundProxyEnabled: false,
    outboundProxyUrl: proxy, headroomUrl: headroom, samlEntryPoint: headroom,
    providerOverrides: { openai: { headers: { "X-Api-Key": customHeader, "X-Other": "opaque" } } },
  };
  pool = { id: "p", type: "http", proxyUrl: proxy };
  fake.getSettings.mockImplementation(async () => settings);
  fake.updateSettings.mockImplementation(async (patch) => settings = { ...settings, ...patch });
  fake.getProxyPools.mockResolvedValue([pool]);
  fake.getProxyPoolById.mockResolvedValue(pool);
  fake.updateProxyPool.mockImplementation(async (_, patch) => ({ ...pool, ...patch }));
});
afterEach(() => vi.unstubAllEnvs());

it("masks settings responses and preserves URL and header credentials on edit", async () => {
  const metadata = await data(await settingsApi.GET());
  expect(metadata).toMatchObject({
    outboundProxyUrl: mask, headroomUrl: "https://***:***@headroom.example.test/",
    samlEntryPoint: "https://***:***@headroom.example.test/",
    providerOverrides: { openai: { headers: { "X-Api-Key": "***", "X-Other": "***" } } },
  });
  const { outboundProxyUrl, headroomUrl, providerOverrides } = metadata;
  await data(await settingsApi.PATCH(request("PATCH", { outboundProxyUrl, headroomUrl, providerOverrides })));
  expect(settings.outboundProxyUrl).toBe(proxy);
  expect(settings.headroomUrl).toBe(headroom);
  expect(settings.providerOverrides.openai.headers["X-Api-Key"]).toBe(customHeader);
});

it("preserves a masked header through the provider override form and rejects moving its placeholder", async () => {
  const ctx = context("openai");
  const { headers } = await data(await overridesApi.GET(request(), ctx));
  expect(headers["X-Api-Key"]).toBe("***");
  await data(await overridesApi.PUT(request("PUT", { headers: { ...headers, "X-Other": "updated" } }), ctx));
  expect(settings.providerOverrides.openai.headers).toEqual({ "X-Api-Key": customHeader, "X-Other": "updated" });
  const invalid = await overridesApi.PUT(request("PUT", { headers: { "X-New-Key": "***" } }), ctx);
  expect(invalid.status).toBe(400);
});

it("masks list and detail metadata and round trips an unchanged proxy pool URL", async () => {
  fake.getProviderConnections.mockResolvedValue([
    { id: "c", provider: "codex", authType: "oauth", providerSpecificData: { connectionProxyUrl: proxy } },
  ]);
  expect((await data(await client(request()))).connections[0].providerSpecificData.connectionProxyUrl).toBe(mask);
  expect((await data(await pools(request()))).proxyPools[0].proxyUrl).toBe(mask);
  const ctx = context(pool.id);
  expect((await data(await poolApi.GET(request(), ctx))).proxyPool.proxyUrl).toBe(mask);
  expect((await data(await poolApi.PUT(request("PUT", { name: "updated", proxyUrl: mask }), ctx))).proxyPool.proxyUrl).toBe(mask);
  expect(fake.updateProxyPool).toHaveBeenCalledWith(pool.id, { name: "updated", proxyUrl: proxy });
});

it("uses the saved outbound credentials when the profile tests the displayed proxy URL", async () => {
  fake.testProxyUrl.mockResolvedValue({ ok: true, status: 200 });
  await data(await proxyTest(request("POST", { proxyUrl: mask })));
  expect(fake.testProxyUrl).toHaveBeenCalledWith(expect.objectContaining({ proxyUrl: proxy }));
  const stale = await proxyTest(request("POST", { proxyUrl: mask.replace("proxy.example", "new.example") }));
  expect(stale.status).toBe(400);
  expect(fake.testProxyUrl).toHaveBeenCalledTimes(1);
});

it("deduplicates a batch import without exposing the stored authenticated URL", async () => {
  const response = await createPool(request("POST", { name: "duplicate", proxyUrl: proxy, skipDuplicate: true }));
  expect(await data(response)).toEqual({ skipped: true });
});
