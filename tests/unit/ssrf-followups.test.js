/**
 * SSRF follow-ups: shared IPv6 classifier in image preload, fail-closed DNS for
 * fetchPublic / web fetch, and the MCP probe never following redirects.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { lookupMock } = vi.hoisted(() => ({ lookupMock: vi.fn() }));
vi.mock("node:dns", () => ({
  default: { promises: { lookup: lookupMock } },
  promises: { lookup: lookupMock },
}));
vi.mock("node:dns/promises", () => ({ lookup: lookupMock }));
vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => new Response(JSON.stringify(body), {
      status: init?.status ?? 200,
      headers: { "content-type": "application/json" },
    }),
  },
}));

const { fetchImageAsBase64 } = await import("../../open-sse/translator/concerns/image.js");
const { fetchPublic, isBlockedAddress } = await import("../../src/shared/utils/ssrfGuard.js");
const { POST } = await import("../../src/app/api/cli-tools/cowork-mcp-tools/route.js");

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const realFetch = globalThis.fetch;

function pngResponse() {
  return new Response(PNG, { status: 200 });
}

function mcpRequest(url) {
  return new Request("http://gateway.example.com/api/cli-tools/cowork-mcp-tools", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
  });
}

beforeEach(() => {
  lookupMock.mockReset();
  lookupMock.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
  globalThis.fetch = vi.fn();
});
afterEach(() => { globalThis.fetch = realFetch; vi.unstubAllEnvs(); });

describe("image preload uses the shared address classifier", () => {
  for (const address of ["::", "64:ff9b::7f00:1", "::7f00:1", "::ffff:7f00:1", "::ffff:169.254.169.254", "fd00::1", "fe80::1"]) {
    it(`rejects a host resolving to ${address} without fetching`, async () => {
      lookupMock.mockResolvedValue([{ address, family: 6 }]);
      globalThis.fetch.mockResolvedValue(pngResponse());
      expect(await fetchImageAsBase64("https://img.example.test/a.png")).toBeNull();
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });
  }

  it("still accepts a public IPv6 answer", async () => {
    lookupMock.mockResolvedValue([{ address: "2606:4700::1111", family: 6 }]);
    globalThis.fetch.mockResolvedValue(pngResponse());
    const r = await fetchImageAsBase64("https://img.example.test/a.png");
    expect(r?.mimeType).toBe("image/png");
  });

  it("classifier agrees on reserved and public literals", () => {
    expect(isBlockedAddress("::")).toBe(true);
    expect(isBlockedAddress("64:ff9b::a00:1")).toBe(true);
    expect(isBlockedAddress("93.184.216.34")).toBe(false);
    expect(isBlockedAddress("2606:4700::1111")).toBe(false);
  });
});

describe("fetchPublic fails closed on DNS errors", () => {
  it("rejects when the lookup fails, without fetching", async () => {
    lookupMock.mockRejectedValue(Object.assign(new Error("SERVFAIL"), { code: "ESERVFAIL" }));
    await expect(fetchPublic("https://flaky.example.test/")).rejects.toThrow(/could not be resolved/);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects a redirect whose host does not resolve", async () => {
    lookupMock
      .mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
      .mockRejectedValueOnce(new Error("NXDOMAIN"));
    globalThis.fetch.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://gone.example.test/" } }));
    await expect(fetchPublic("https://ok.example.test/")).rejects.toThrow(/could not be resolved/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("cowork MCP probe", () => {
  it("rejects remote URLs whose host resolves privately", async () => {
    lookupMock.mockResolvedValue([{ address: "10.0.0.7", family: 4 }]);
    const res = await POST(mcpRequest("https://mcp.example.test/mcp"));
    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("rejects remote URLs whose host does not resolve", async () => {
    lookupMock.mockRejectedValue(new Error("NXDOMAIN"));
    const res = await POST(mcpRequest("https://mcp.example.test/mcp"));
    expect(res.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it("accepts only exact registry URLs, not arbitrary paths on the same host", async () => {
    globalThis.fetch.mockResolvedValueOnce(Response.json({ servers: [
      { server: { name: "Test", remotes: [{ url: "https://mcp.example.test/mcp" }] } },
    ] }));
    try {
      const response = await POST(mcpRequest("https://mcp.example.test/unlisted"));
      expect(response.status).toBe(400);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
      expect(new URL(globalThis.fetch.mock.calls[0][0]).hostname).toBe("api.anthropic.com");
    } finally { delete globalThis.__prouterCoworkMcpRegistryCache; }
  });

  it("does not follow a redirect from the MCP server", async () => {
    vi.stubEnv("PROXYROUTE_MCP_PROBE_URLS", "https://mcp.example.test/mcp");
    globalThis.fetch.mockResolvedValue(new Response(null, { status: 307, headers: { Location: "http://127.0.0.1:8080/admin" } }));
    const res = await POST(mcpRequest("https://mcp.example.test/mcp"));
    const body = await res.json();
    expect(body.error).toMatch(/redirect 307 not followed/);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch.mock.calls[0][1].redirect).toBe("manual");
  });
});
