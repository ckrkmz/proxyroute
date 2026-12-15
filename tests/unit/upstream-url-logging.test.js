import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { logUrl } from "open-sse/utils/logUrl.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const { fetch } = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock("undici", () => ({ fetch, Agent: class {} }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("upstream URL diagnostics", () => {
  it("drops userinfo, query and fragment from URLs", () => {
    const endpoint = new URL("https://upstream.example.test/v1/inference");
    const expected = endpoint.href;
    endpoint.username = "fixture";
    endpoint.password = randomUUID();
    endpoint.searchParams.set("key", randomUUID());
    endpoint.hash = randomUUID();
    expect(logUrl(endpoint)).toBe(expected);
    expect(logUrl(endpoint.href)).toBe(expected);
  });

  it("does not echo unparseable input", () => {
    expect(logUrl("invalid?key=" + randomUUID())).toBe("unparseable-url");
  });

  it("logs a sanitized URL when retrying after a TLS certificate error", async () => {
    vi.stubEnv("ALLOW_INSECURE_TLS_FALLBACK", "1");
    vi.stubEnv("STRICT_SSL", "0");
    vi.stubEnv("NO_PROXY", "*");
    vi.stubEnv("no_proxy", "*");
    const endpoint = new URL("https://upstream.example.test/v1/inference");
    const expected = endpoint.href;
    endpoint.searchParams.set("key", randomUUID());
    fetch.mockRejectedValueOnce(Object.assign(new Error("fixture certificate error"), { code: "CERT_HAS_EXPIRED" }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await proxyAwareFetch(endpoint.href)).status).toBe(204);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(`insecure TLS: ${expected}`));
    expect(warn.mock.calls.flat().join(" ")).not.toContain(endpoint.search);
    expect(fetch).toHaveBeenLastCalledWith(endpoint.href, expect.any(Object));
  });
});
