import dns from "node:dns";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({ fetch: vi.fn(), connect: vi.fn() }));
vi.mock("undici", async (original) => ({
  ...await original(),
  fetch: fake.fetch,
  Pool: class { connect(options) { return fake.connect(options); } },
  ProxyAgent: class { constructor(options) { this.options = options; } },
}));

import { proxyAwareFetch, resetDirectDispatchersForTests } from "open-sse/utils/proxyFetch.js";
import { toProxyPoolResponse } from "@/lib/network/relayAuth.js";

const upstream = "https://custom-provider.example.test:8443/v1";
const relay = "https://relay.example.test/";
const proxy = "https://forward-proxy.example.test:8888";
const guarded = { guardProviderUrl: true };
const publicDns = { address: "2606:4700:4700::1111", family: 6 };
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("ALLOW_PRIVATE_PROVIDER_URLS", "");
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([publicDns]);
  resetDirectDispatchersForTests();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

it.each(["vercel", "cloudflare", "deno", "netlify"])("marks unsigned %s pools for redeploy", (type) => {
  expect(toProxyPoolResponse({ proxyUrl: relay, type }).needsRedeploy).toBe(true);
  const signed = toProxyPoolResponse({ proxyUrl: relay, type, relaySecret: "1".repeat(64) });
  expect(signed.needsRedeploy).toBe(false);
  expect(signed).not.toHaveProperty("relaySecret");
});

it("allows unsigned relays only on the existing built-in transport", async () => {
  const config = { vercelRelayUrl: relay };
  await expect(proxyAwareFetch(upstream, {}, { ...config, ...guarded })).rejects.toThrow("unsigned relay");
  expect(fake.fetch).not.toHaveBeenCalled();
  fake.fetch.mockResolvedValue(new Response(null, { status: 204 }));
  expect((await proxyAwareFetch(upstream, {}, config)).ok).toBe(true);
  expect(fake.fetch).toHaveBeenCalledExactlyOnceWith(relay, expect.objectContaining({ redirect: "manual" }));
});

it("pins the CONNECT authority while dispatching the original HTTPS origin", async () => {
  fake.fetch.mockImplementation(async (url, { dispatcher, headers }) => {
    expect(url).toBe(upstream);
    expect(headers.get("host")).toBe(new URL(upstream).host);
    const originalHost = new URL(url).host;
    const client = dispatcher.options.clientFactory(new URL(proxy), {});
    await client.connect({ path: originalHost, headers: { host: originalHost, "custom-proxy-header": "kept" } });
    expect(dispatcher.options.requestTls.rejectUnauthorized).toBeUndefined();
    return new Response(null, { status: 204 });
  });

  const config = { ...guarded, enabled: true, url: proxy, strictProxy: true };
  expect((await proxyAwareFetch(upstream, { singleAttempt: true, headers: { host: "other.example.test" } }, config)).ok).toBe(true);
  expect(dns.promises.lookup).toHaveBeenCalledTimes(2);
  expect(fake.connect).toHaveBeenCalledExactlyOnceWith({
    path: `[${publicDns.address}]:8443`,
    headers: { host: `[${publicDns.address}]:8443`, "custom-proxy-header": "kept" },
  });
});

it("checks the local DNS answers again before dispatching over SOCKS", async () => {
  fake.fetch.mockResolvedValue(new Response(null, { status: 204 }));
  const config = { ...guarded, enabled: true, url: "socks5://proxy.example.test:1080" };
  expect((await proxyAwareFetch(upstream, {}, config)).ok).toBe(true);
  expect(dns.promises.lookup).toHaveBeenCalledTimes(2);
  expect(fake.fetch).toHaveBeenCalledTimes(1);
});

it.each(["https", "socks5"])("rejects nonpublic answers before opening a %s proxy tunnel", async (scheme) => {
  dns.promises.lookup.mockResolvedValueOnce([publicDns]).mockResolvedValue([
    publicDns, { address: "10.0.0.1", family: 4 },
  ]);
  const url = `${scheme}://proxy.example.test:1080`;
  fake.fetch.mockImplementation(async (target, { dispatcher }) => {
    const client = dispatcher.options.clientFactory(new URL(url), {});
    await client.connect({ path: new URL(target).host, headers: {} });
  });
  await expect(proxyAwareFetch(upstream, {}, { ...guarded, enabled: true, url }))
    .rejects.toThrow("hostname resolves to an internal host");
  expect(fake.connect).not.toHaveBeenCalled();
  expect(fake.fetch).toHaveBeenCalledTimes(scheme === "https" ? 1 : 0);
});
