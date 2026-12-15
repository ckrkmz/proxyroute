import { afterEach, describe, expect, it, vi } from "vitest";
import { KiroExecutor } from "open-sse/executors/kiro.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { refreshKiroToken } from "open-sse/services/tokenRefresh/providers.js";
import { buildKiroCreateResponseUrl } from "open-sse/utils/kiroCreateResponse.js";

const { proxyAwareFetch } = vi.hoisted(() => ({ proxyAwareFetch: vi.fn() }));
vi.mock("open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch }));

const invalidRegions = ["us-east-1.example.test#", "example.test/", "us-east-1@x", "", undefined];
const profileArn = (region) => `arn:aws:codewhisperer:${region || ""}:123456789012:profile/example`;

afterEach(() => {
  vi.unstubAllGlobals();
  proxyAwareFetch.mockReset();
});

describe("Kiro region routing", () => {
  it.each([...invalidRegions, "eu-central-1"])("uses a valid Amazon Q host for model listing (region %s)", async (region) => {
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ models: [] }));
    vi.stubGlobal("fetch", fetchMock);
    await resolveKiroModels({
      accessToken: "test-bearer",
      providerSpecificData: { profileArn: profileArn(region) },
    }, { forceRefresh: true });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(new URL(url).hostname).toBe(`q.${region === "eu-central-1" ? region : "us-east-1"}.amazonaws.com`);
    expect(init.headers.Authorization).toBe("Bearer test-bearer");
  });

  it.each([...invalidRegions, 123])("falls back for invalid runtime regions (%s)", (region) => {
    const executor = new KiroExecutor();
    expect(executor.getOrderedBaseUrls({ providerSpecificData: { region } })).toEqual(
      executor.getOrderedBaseUrls({ providerSpecificData: { region: "us-east-1" } }),
    );
    expect(new URL(buildKiroCreateResponseUrl(region)).hostname).toBe("runtime.us-east-1.kiro.dev");
  });

  it.each([...invalidRegions, "us-iso-east-1"])("routes IDC refresh through AWS only (region %s)", async (region) => {
    proxyAwareFetch.mockResolvedValueOnce(Response.json({ accessToken: "new-access-token" }));
    const log = { warn: vi.fn() };
    const refreshToken = `fake-refresh-${String(region)}`;
    const result = await refreshKiroToken(refreshToken, {
      authMethod: "idc",
      clientId: "test-id",
      clientSecret: "test-client-secret",
      profileArn: profileArn("us-east-1"),
      region,
    }, log);

    expect(result?.accessToken).toBe("new-access-token");
    const valid = region === "us-iso-east-1";
    const endpoint = `https://oidc.${valid ? region : "us-east-1"}.amazonaws.com/token`;
    expect(proxyAwareFetch).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ method: "POST" }), null);
    if (valid) {
      expect(log.warn).not.toHaveBeenCalled();
    } else {
      expect(log.warn).toHaveBeenCalledExactlyOnceWith("TOKEN_REFRESH", "Invalid or missing Kiro AWS region; using us-east-1");
    }
  });
});
