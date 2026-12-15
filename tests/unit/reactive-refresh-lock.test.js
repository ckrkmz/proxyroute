import { describe, it, expect, vi, afterEach } from "vitest";
import {
  refreshRejectedCredentials,
  setCredentialStore,
} from "../../open-sse/services/oauthCredentialManager.js";

const proxyAwareFetch = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", async (importOriginal) => ({
  ...(await importOriginal()),
  proxyAwareFetch,
}));

afterEach(() => setCredentialStore(null));

function createStore(row) {
  const saves = [];
  return {
    row,
    saves,
    load: vi.fn(async () => ({ ...row })),
    save: vi.fn(async (_id, refreshed) => {
      saves.push(refreshed);
      Object.assign(row, refreshed);
    }),
  };
}

describe("refreshRejectedCredentials", () => {
  it("shares one refresh between concurrent rejections of the same connection", async () => {
    const store = createStore({ accessToken: "at-old", refreshToken: "rt-1" });
    setCredentialStore(store);

    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const refreshFn = vi.fn(async () => {
      await gate;
      return { accessToken: "at-new", refreshToken: "rt-2" };
    });

    const a = refreshRejectedCredentials("claude", { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" }, refreshFn);
    const b = refreshRejectedCredentials("claude", { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" }, refreshFn);
    release();

    const [ra, rb] = await Promise.all([a, b]);
    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(ra.accessToken).toBe("at-new");
    expect(rb.accessToken).toBe("at-new");
    expect(store.saves).toHaveLength(1);
  });

  it("adopts tokens another request already stored instead of spending the old refresh token", async () => {
    const store = createStore({ accessToken: "at-new", refreshToken: "rt-2", lastRefreshAt: "2026-01-01T00:00:00.000Z" });
    setCredentialStore(store);
    const refreshFn = vi.fn();

    const result = await refreshRejectedCredentials(
      "kiro",
      { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" },
      refreshFn,
    );

    expect(refreshFn).not.toHaveBeenCalled();
    expect(result).toMatchObject({ accessToken: "at-new", refreshToken: "rt-2" });
  });

  it("refreshes with the stored refresh token when the snapshot is stale", async () => {
    const store = createStore({ accessToken: "at-old", refreshToken: "rt-2" });
    setCredentialStore(store);
    const credentials = { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" };
    const refreshFn = vi.fn(async () => ({ accessToken: "at-3", refreshToken: credentials.refreshToken + "-next" }));

    const result = await refreshRejectedCredentials("gemini", credentials, refreshFn);

    expect(result.refreshToken).toBe("rt-2-next");
    expect(store.row.accessToken).toBe("at-3");
  });

  it("serialises a later rejection behind the persisted result of an earlier refresh", async () => {
    const store = createStore({ accessToken: "at-old", refreshToken: "rt-1" });
    setCredentialStore(store);
    const refreshFn = vi.fn(async () => ({ accessToken: "at-new", refreshToken: "rt-2" }));

    await refreshRejectedCredentials("claude", { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" }, refreshFn);
    const second = await refreshRejectedCredentials("claude", { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" }, refreshFn);

    expect(refreshFn).toHaveBeenCalledTimes(1);
    expect(second.accessToken).toBe("at-new");
  });

  it("does not persist an unrecoverable refresh failure", async () => {
    const store = createStore({ accessToken: "at-old", refreshToken: "rt-1" });
    setCredentialStore(store);

    const result = await refreshRejectedCredentials(
      "claude",
      { connectionId: "c1", accessToken: "at-old", refreshToken: "rt-1" },
      async () => ({ error: "invalid_grant", status: 400 }),
    );

    expect(result.error).toBe("invalid_grant");
    expect(store.save).not.toHaveBeenCalled();
  });

  it("works without a registered store", async () => {
    const refreshFn = vi.fn(async () => ({ accessToken: "at-new" }));
    const result = await refreshRejectedCredentials("claude", { accessToken: "at-old", refreshToken: "rt-1" }, refreshFn);
    expect(result.accessToken).toBe("at-new");
  });
});

describe("DefaultExecutor refresh failure body", () => {
  it("returns invalid_grant instead of null so the account is flagged for re-auth", async () => {
    proxyAwareFetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: "invalid_grant", error_description: "revoked" }), { status: 400 }));
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const executor = new DefaultExecutor("claude");
    const result = await executor.refreshWithForm("https://example.invalid/token", { refresh_token: "rt" });
    expect(result).toMatchObject({ error: "invalid_grant", status: 400, error_description: "revoked" });
  });

  it("keeps transient failures as null so refreshWithRetry retries", async () => {
    proxyAwareFetch.mockResolvedValueOnce(new Response("upstream down", { status: 503 }));
    const { DefaultExecutor } = await import("../../open-sse/executors/default.js");
    const result = await new DefaultExecutor("claude").refreshWithForm("https://example.invalid/token", { refresh_token: "rt" });
    expect(result).toBeNull();
  });
});
