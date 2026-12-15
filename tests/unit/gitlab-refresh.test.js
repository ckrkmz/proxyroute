import { describe, it, expect, vi, afterEach } from "vitest";
import { refreshGitLabToken, resolveGitLabTokenUrl } from "../../open-sse/services/tokenRefresh/providers.js";
import { refreshTokenByProvider } from "../../open-sse/services/tokenRefresh.js";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function mockFetch(response) {
  const fn = vi.fn(async () => response);
  globalThis.fetch = fn;
  return fn;
}

describe("resolveGitLabTokenUrl", () => {
  it("uses the stored self-hosted base URL, keeping a sub-path", () => {
    expect(resolveGitLabTokenUrl({ baseUrl: "https://git.example.com/gitlab/" })).toBe("https://git.example.com/gitlab/oauth/token");
  });
  it("falls back to gitlab.com", () => {
    expect(resolveGitLabTokenUrl({})).toBe("https://gitlab.com/oauth/token");
  });
  it("rejects non-http schemes and embedded credentials", () => {
    expect(resolveGitLabTokenUrl({ baseUrl: "file:///etc/passwd" })).toBeNull();
    expect(resolveGitLabTokenUrl({ baseUrl: "https://user:pw@git.example.com" })).toBeNull();
    expect(resolveGitLabTokenUrl({ baseUrl: "not a url" })).toBeNull();
  });
});

describe("refreshGitLabToken", () => {
  const creds = (rt, extra = {}) => ({
    refreshToken: rt,
    providerSpecificData: { baseUrl: "https://git.example.com", clientId: "app-id", ...extra },
  });

  it("posts a refresh grant to the instance and returns rotated tokens", async () => {
    const fetchMock = mockFetch(Response.json({ access_token: "at", refresh_token: "rt-next", expires_in: 7200 }));
    const result = await refreshTokenByProvider("gitlab", creds("rt-a"));
    expect(result).toEqual({ accessToken: "at", refreshToken: "rt-next", expiresIn: 7200 });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://git.example.com/oauth/token");
    const body = new URLSearchParams(init.body);
    expect(Object.fromEntries(body)).toEqual({ grant_type: "refresh_token", refresh_token: "rt-a", client_id: "app-id" });
  });

  it("sends the client secret only when one was stored", async () => {
    const fetchMock = mockFetch(Response.json({ access_token: "at" }));
    await refreshGitLabToken(creds("rt-b", { clientSecret: "s" }));
    expect(new URLSearchParams(fetchMock.mock.calls[0][1].body).get("client_secret")).toBe("s");
  });

  it("reports invalid_grant as unrecoverable", async () => {
    mockFetch(new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), { status: 400 }));
    const result = await refreshGitLabToken(creds("rt-c"));
    expect(result).toMatchObject({ error: "invalid_grant", status: 400 });
  });

  it("returns null on transient failures and without a clientId", async () => {
    mockFetch(new Response("down", { status: 503 }));
    expect(await refreshGitLabToken(creds("rt-d"))).toBeNull();
    const fetchMock = mockFetch(Response.json({}));
    expect(await refreshGitLabToken({ refreshToken: "rt-e", providerSpecificData: { baseUrl: "https://git.example.com" } })).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
