import { afterEach, describe, it, expect, vi } from "vitest";
import { resolveBaseUrl } from "../../open-sse/handlers/search/callers.js";
import { handleSearchCore } from "../../open-sse/handlers/search/index.js";

vi.mock("node:dns", () => ({
  default: { promises: { lookup: async (host) => [{ address: host === "search.internal" ? "10.1.2.3" : "93.184.216.34", family: 4 }] } },
}));

const CONFIG = { id: "searxng", baseUrl: "https://searxng.example.com" };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

describe("resolveBaseUrl SSRF guard", () => {
  it("uses provider default when no override", () => {
    expect(resolveBaseUrl(CONFIG, {})).toBe("https://searxng.example.com");
  });

  it("allows public https override", () => {
    const params = { providerOptions: { baseUrl: "https://my-searxng.example.com" } };
    expect(resolveBaseUrl(CONFIG, params)).toBe("https://my-searxng.example.com");
  });

  it("allows public http override", () => {
    const params = { providerOptions: { baseUrl: "http://searxng.example.net" } };
    expect(resolveBaseUrl(CONFIG, params)).toBe("http://searxng.example.net");
  });

  it("rejects loopback override", () => {
    const params = { providerOptions: { baseUrl: "http://127.0.0.1:18999" } };
    expect(() => resolveBaseUrl(CONFIG, params)).toThrow();
  });

  it("rejects private IP override", () => {
    for (const ip of ["10.0.0.1", "192.168.1.1", "172.16.0.1"]) {
      const params = { providerOptions: { baseUrl: `http://${ip}` } };
      expect(() => resolveBaseUrl(CONFIG, params), `should reject ${ip}`).toThrow();
    }
  });

  it("rejects localhost hostname override", () => {
    const params = { providerOptions: { baseUrl: "http://localhost:8080" } };
    expect(() => resolveBaseUrl(CONFIG, params)).toThrow();
  });

  it("rejects cloud metadata override", () => {
    const params = { providerOptions: { baseUrl: "http://169.254.169.254/latest/meta-data" } };
    expect(() => resolveBaseUrl(CONFIG, params)).toThrow();
  });

  it("rejects non-http protocols", () => {
    for (const proto of ["file:///etc/passwd", "gopher://127.0.0.1:70", "ftp://10.0.0.1"]) {
      const params = { providerOptions: { baseUrl: proto } };
      expect(() => resolveBaseUrl(CONFIG, params), `should reject ${proto}`).toThrow();
    }
  });
});

describe("credentialed web search destinations", () => {
  it.each([undefined, "https://saved.example.com/search"])("uses only a saved endpoint or the provider default (%s)", (baseUrl) => {
    expect(resolveBaseUrl({ baseUrl: "https://default.example.com" }, {
      token: "stored-key",
      providerOptions: { baseUrl: "https://client.example.com" },
      providerSpecificData: { baseUrl },
    })).toBe(baseUrl || "https://default.example.com");
  });

  it("does not follow a redirect carrying a provider key", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.redirect("https://redirect.example.com/search", 307));
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleSearchCore({
      body: { query: "test", provider_options: { baseUrl: "https://client.example.com" } },
      provider: { id: "serper" },
      providerConfig: { authType: "apikey", baseUrl: "https://default.example.com" },
      credentials: { apiKey: "stored-key", providerSpecificData: { baseUrl: "https://saved.example.com" } },
    });

    expect(result).toMatchObject({ success: false, status: 502 });
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith("https://saved.example.com/search",
      expect.objectContaining({ headers: expect.objectContaining({ "X-API-Key": "stored-key" }), redirect: "manual" }));
  });

  it("allows a private saved search origin without granting it to a request override", async () => {
    const origin = "https://search.internal";
    vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", origin);
    const fetchMock = vi.fn(async () => Response.json({ organic: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const args = {
      body: { query: "test" },
      provider: { id: "serper" },
      providerConfig: { authType: "apikey", baseUrl: "https://default.example.com" },
      credentials: { apiKey: "stored-key", providerSpecificData: { baseUrl: origin } },
    };
    expect((await handleSearchCore(args)).success).toBe(true);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(origin + "/search", expect.any(Object));
    const noAuthRequest = {
      body: { query: "test", provider_options: { baseUrl: origin } },
      provider: { id: "searxng" },
      providerConfig: { authType: "none", baseUrl: "https://default.example.com" },
    };
    expect((await handleSearchCore(noAuthRequest)).success).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sets the same redirect policy for chat based search with a custom credential header", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(Response.json({ candidates: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await handleSearchCore({
      body: { query: "test", provider_options: { baseUrl: "https://client.example.com" } },
      provider: { id: "gemini", searchViaChat: { defaultModel: "test-model" } },
      credentials: { apiKey: "stored-key" },
    });
    expect(result.success).toBe(true);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^https:\/\/generativelanguage\.googleapis\.com\//),
      expect.objectContaining({ headers: expect.objectContaining({ "x-goog-api-key": "stored-key" }), redirect: "error" }));
  });
});
