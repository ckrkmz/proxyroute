import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ transport: vi.fn(), connect: vi.fn() }));
vi.mock("undici", async (original) => ({
  ...await original(),
  fetch: mocks.transport,
  Agent: class { constructor(options) { this.options = options; } },
  ProxyAgent: class { constructor(options) { this.options = options; } },
  Pool: class { connect(options) { return mocks.connect(options); } },
}));

import { proxyAwareFetch, resetDirectDispatchersForTests } from "open-sse/utils/proxyFetch.js";
import { fetchProviderUrl, resolveProviderTarget, resolveProxyTarget } from "@/lib/network/providerUrlPolicy.js";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy.js";
import { testProxyUrl } from "@/lib/network/proxyTest.js";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";

const provider = "https://provider.example.test";
const proxy = "https://proxy.example.test:8443";
const publicAddress = { address: "93.184.216.34", family: 4 };
const privateAddress = { address: "10.1.2.3", family: 4 };
const localAddress = { address: "127.0.0.1", family: 4 };
const guarded = { guardProviderUrl: true, strictProxy: true };
const proxied = { ...guarded, enabled: true, url: proxy };
const lookup = (fn, hostname, opts = {}) => new Promise((resolve, reject) => fn(
  hostname, opts, (err, value) => err ? reject(err) : resolve(value),
));
const ok = () => new Response(null, { status: 200 });

beforeEach(() => {
  vi.resetAllMocks();
  resetDirectDispatchersForTests();
  for (const key of [
    "PROXYROUTE_ALLOWED_PROVIDER_ORIGINS", "PROXYROUTE_PRIVATE_PROVIDER_ORIGINS",
    "PROXYROUTE_ALLOWED_PROXY_ORIGINS", "PROXYROUTE_PRIVATE_PROXY_ORIGINS",
    "ALLOW_PRIVATE_PROVIDER_URLS", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY",
    "PROXYROUTE_PROXY_MANAGED", "PROXYROUTE_PROXY_URL", "PROXYROUTE_NO_PROXY",
  ]) vi.stubEnv(key, undefined);
  vi.stubEnv("NO_PROXY", "*");
  vi.stubGlobal("fetch", vi.fn(async () => ok()));
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([publicAddress]);
  vi.spyOn(dns, "lookup").mockImplementation((_hostname, _opts, cb) => cb(null, [publicAddress]));
  mocks.transport.mockImplementation(async () => ok());
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("operator origin lists", () => {
  it("permits public HTTPS by default and restricts the scheme, hostname, and port when opted in", async () => {
    await expect(resolveProviderTarget(provider)).resolves.toMatchObject({ mode: "public" });
    await expect(resolveProviderTarget(provider.replace("https:", "http:"))).rejects.toThrow("must use HTTPS");
    vi.stubEnv("PROXYROUTE_ALLOWED_PROVIDER_ORIGINS", "https://PROVIDER.example.test:443/,http://other.example.test:8000");
    await expect(resolveProviderTarget(`${provider}/v1/models`)).resolves.toMatchObject({ mode: "public" });
    await expect(resolveProviderTarget("http://other.example.test:8000/v1")).resolves.toMatchObject({ mode: "public" });
    for (const url of [`${provider}:8443/`, "https://provider.example.test.evil.test", "http://other.example.test"]) {
      await expect(resolveProviderTarget(url)).rejects.toThrow("origin is not in");
    }
    vi.stubEnv("PROXYROUTE_ALLOWED_PROVIDER_ORIGINS", `${provider}/v1`);
    await expect(resolveProviderTarget(provider)).rejects.toThrow("invalid origin in");
  });

  it("allows private addresses only for an exact origin in the correct list", async () => {
    dns.promises.lookup.mockResolvedValue([privateAddress]);
    vi.stubEnv("ALLOW_PRIVATE_PROVIDER_URLS", "true");
    await expect(resolveProviderTarget(provider)).rejects.toThrow("internal host");
    vi.stubEnv("PROXYROUTE_ALLOWED_PROVIDER_ORIGINS", provider);
    await expect(resolveProviderTarget(provider)).rejects.toThrow("internal host");
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", provider);
    await expect(resolveProviderTarget(provider)).resolves.toMatchObject({ mode: "private" });
    await expect(resolveProxyTarget(provider)).rejects.toThrow("internal host");
    await expect(resolveProviderTarget(`${provider}:9443/`)).rejects.toThrow("origin is not in");
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", proxy);
    await expect(resolveProxyTarget(proxy)).resolves.toMatchObject({ mode: "private" });
  });

  it.each([
    ["169.254.169.254", 4], ["100.100.100.200", 4], ["168.63.129.16", 4],
    ["::ffff:169.254.169.254", 6], ["fd00:ec2::254", 6], ["fe80::1", 6],
    ["::", 6], ["224.0.0.2", 4], ["255.255.255.255", 4],
  ])("rejects reserved address %s despite an exact private exception", async (address, family) => {
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", provider);
    dns.promises.lookup.mockResolvedValue([publicAddress, { address, family }]);
    await expect(fetchProviderUrl(provider)).rejects.toThrow("internal host");
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("guarded dispatch", () => {
  it("checks all connection-time answers even if the socket requests IPv4 only", async () => {
    dns.lookup.mockImplementation((_host, _options, cb) => cb(null, [
      publicAddress, { address: "::1", family: 6 },
    ]));
    mocks.transport.mockImplementation(async (url, { dispatcher }) => {
      await lookup(dispatcher.options.connect.lookup, new URL(url).hostname, { family: 4 });
      return ok();
    });
    await expect(proxyAwareFetch(provider, {}, guarded)).rejects.toThrow("internal host");
    expect(dns.lookup).toHaveBeenCalledExactlyOnceWith("provider.example.test",
      { all: true, verbatim: true }, expect.any(Function));
  });

  it("keeps stock Ollama on verified loopback and ignores ambient proxies", async () => {
    vi.stubEnv("NO_PROXY", "");
    vi.stubEnv("HTTPS_PROXY", proxy);
    vi.stubEnv("HTTP_PROXY", proxy);
    dns.promises.lookup.mockResolvedValue([localAddress]);
    dns.lookup.mockImplementation((_host, _options, cb) => cb(null, [localAddress]));
    const stock = { builtinLoopback: "ollama-local" };
    mocks.transport.mockImplementation(async (url, { dispatcher }) => {
      expect(await lookup(dispatcher.options.connect.lookup, new URL(url).hostname)).toBe(localAddress.address);
      return ok();
    });
    const local = "http://localhost:11434/api/chat";
    await expect(proxyAwareFetch(local, {}, stock)).resolves.toMatchObject({ ok: true });
    expect(dns.promises.lookup).toHaveBeenCalledExactlyOnceWith("localhost", expect.any(Object));
    await expect(proxyAwareFetch(local, {}, { ...stock, enabled: true, url: proxy })).rejects.toThrow("requires a direct connection");
    await expect(proxyAwareFetch(local, {}, guarded)).rejects.toThrow("must use HTTPS");
    dns.promises.lookup.mockResolvedValue([publicAddress]);
    await expect(proxyAwareFetch(local, {}, stock)).rejects.toThrow("internal host");
  });

  it("enforces TLS even with legacy insecure retry enabled, and refuses redirects", async () => {
    vi.stubEnv("ALLOW_INSECURE_TLS_FALLBACK", "true");
    const certError = Object.assign(new Error("untrusted cert"), { code: "SELF_SIGNED_CERT_IN_CHAIN" });
    mocks.transport.mockRejectedValueOnce(certError);
    await expect(proxyAwareFetch(provider, {}, guarded)).rejects.toBe(certError);
    expect(mocks.transport).toHaveBeenCalledTimes(1);
    expect(mocks.transport.mock.calls[0][1].dispatcher.options.connect.rejectUnauthorized).toBe(true);

    mocks.transport.mockResolvedValueOnce(Response.redirect("https://elsewhere.example.test/"));
    await expect(proxyAwareFetch(provider, { redirect: "follow" }, guarded)).rejects.toThrow("Upstream returned a redirect");
    expect(mocks.transport.mock.calls[1][1].redirect).toBe("manual");
    expect(mocks.transport).toHaveBeenCalledTimes(2);
  });

  it("validates both ends of CONNECT and retains the upstream host", async () => {
    vi.stubEnv("PROXYROUTE_ALLOWED_PROXY_ORIGINS", proxy);
    mocks.transport.mockImplementation(async (url, options) => {
      const { clientFactory, proxyTls, requestTls } = options.dispatcher.options;
      expect(await lookup(proxyTls.lookup, "proxy.example.test")).toBe(publicAddress.address);
      expect(proxyTls.rejectUnauthorized && requestTls.rejectUnauthorized).toBe(true);
      expect(options.headers.get("host")).toBe(new URL(url).host);
      const client = clientFactory(new URL(proxy), {});
      await client.connect({ path: "provider.example.test:443", headers: { host: "provider.example.test" } });
      return ok();
    });
    await expect(proxyAwareFetch(provider, { headers: { Host: "another.example.test" } }, proxied)).resolves.toMatchObject({ ok: true });
    expect(mocks.connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: `${publicAddress.address}:443`, headers: { host: `${publicAddress.address}:443` },
    }));
    dns.lookup.mockImplementation((_host, _options, cb) => cb(null, [privateAddress]));
    await expect(proxyAwareFetch(provider, {}, proxied)).rejects.toThrow("internal host");
    expect(mocks.connect).toHaveBeenCalledTimes(1);
  });

  it("rechecks upstream DNS at CONNECT after an initially public answer", async () => {
    dns.promises.lookup.mockResolvedValueOnce([publicAddress]).mockResolvedValueOnce([publicAddress])
      .mockResolvedValueOnce([privateAddress]);
    mocks.transport.mockImplementation((_url, { dispatcher }) => {
      const client = dispatcher.options.clientFactory(new URL(proxy), {});
      return client.connect({ path: "provider.example.test:443", headers: {} });
    });
    await expect(proxyAwareFetch(provider, {}, proxied)).rejects.toThrow("internal host");
    expect(mocks.connect).not.toHaveBeenCalled();
  });

  it("pins a private SOCKS5 proxy when the destination is an explicitly approved IPv4 literal", async () => {
    const socks = "socks5://proxy.example.test:1080";
    const destination = "http://10.1.2.3:8080";
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", socks);
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", destination);
    dns.promises.lookup.mockResolvedValue([localAddress]);
    await expect(proxyAwareFetch(destination, {}, { ...proxied, url: socks })).resolves.toMatchObject({ ok: true });
    expect(mocks.transport.mock.calls[0][1].dispatcher.options.uri).toBe("socks5://127.0.0.1:1080");
  });

  it("never sends custom hostnames to remote DNS via SOCKS or an authenticated relay", async () => {
    await expect(proxyAwareFetch(provider, {}, { ...proxied, url: "socks5://proxy.example.test:1080" }))
      .rejects.toThrow("guarded SOCKS5 requests require");
    await expect(proxyAwareFetch(provider, {}, { ...guarded, vercelRelayUrl: proxy, relaySecret: "1".repeat(64) }))
      .rejects.toThrow("relay requires a public HTTPS IP literal");
    expect(mocks.transport).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("administrative probes", () => {
  it("does not export a reserved proxy hostname under a private exception", () => {
    const metadata = "https://metadata.google.internal";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", metadata);
    applyOutboundProxyEnv({ outboundProxyEnabled: true, outboundProxyUrl: metadata });
    expect(process.env.HTTPS_PROXY).toBeUndefined();
  });

  it("blocks unresolvable proxy endpoints before selecting any transport", async () => {
    dns.promises.lookup.mockRejectedValue(new Error("NXDOMAIN"));
    await expect(proxyAwareFetch("https://another.example.test", {}, { enabled: true, url: proxy }))
      .rejects.toThrow("could not be resolved");
    expect(mocks.transport).not.toHaveBeenCalled();
  });

  it("requires a private proxy opt-in before storing it in env or using it for a test", async () => {
    const privateProxy = "http://127.0.0.1:8080";
    vi.spyOn(console, "warn").mockImplementation(() => {});
    applyOutboundProxyEnv({ outboundProxyEnabled: true, outboundProxyUrl: privateProxy });
    expect(process.env.HTTP_PROXY).toBeUndefined();
    expect(await testProxyUrl({ proxyUrl: privateProxy })).toMatchObject({ status: 400 });
    expect(mocks.transport).not.toHaveBeenCalled();
    vi.stubEnv("PROXYROUTE_PRIVATE_PROXY_ORIGINS", privateProxy);
    applyOutboundProxyEnv({ outboundProxyEnabled: true, outboundProxyUrl: privateProxy });
    expect(process.env.HTTP_PROXY).toBe(`${privateProxy}/`);
    expect(await testProxyUrl({ proxyUrl: privateProxy })).toMatchObject({ ok: true });
    expect(mocks.transport.mock.calls[0][0]).toBe("https://www.google.com/");
    expect(await testProxyUrl({ proxyUrl: privateProxy, testUrl: "https://169.254.169.254/" })).toMatchObject({ status: 400 });
    expect(mocks.transport).toHaveBeenCalledTimes(1);
  });

  it("does not replay headers across a public media redirect or allow a TLS downgrade", async () => {
    fetch.mockResolvedValueOnce(Response.redirect("https://elsewhere.example.test/"));
    await fetchPublic(provider, { headers: { Authorization: "test", "x-api-key": "test" } });
    expect(fetch.mock.calls[1][1].headers).toBeUndefined();
    fetch.mockResolvedValueOnce(Response.redirect("http://provider.example.test/"));
    await expect(fetchPublic(provider)).rejects.toThrow("insecure redirect");
    expect(fetch).toHaveBeenCalledTimes(3);
  });
});
