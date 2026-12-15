import { afterEach, describe, expect, it, vi } from "vitest";
import { dedupRefresh, _resetRejectedRefreshTokens } from "open-sse/services/tokenRefresh/dedup.js";

afterEach(() => {
  _resetRejectedRefreshTokens();
  vi.useRealTimers();
});

describe("rejected refresh tokens", () => {
  it("never sends a refresh token again after the provider rejected it", async () => {
    vi.useFakeTimers();
    const fn = vi.fn(async () => ({ error: "unrecoverable_refresh_error", code: "refresh_token_reused" }));
    const first = await dedupRefresh("codex", "rt-dead", fn);
    vi.advanceTimersByTime(60 * 60 * 1000); // well past the 10s dedup window
    const second = await dedupRefresh("codex", "rt-dead", fn);
    expect(fn).toHaveBeenCalledTimes(1);
    expect(second).toEqual(first);
  });

  it("lets a new token (after re-auth) through", async () => {
    await dedupRefresh("codex", "rt-dead", async () => ({ error: "invalid_grant" }));
    const fn = vi.fn(async () => ({ accessToken: "at", refreshToken: "rt-next" }));
    expect(await dedupRefresh("codex", "rt-new", fn)).toEqual({ accessToken: "at", refreshToken: "rt-next" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries transient failures after the dedup window", async () => {
    vi.useFakeTimers();
    const fn = vi.fn(async () => null);
    await dedupRefresh("codex", "rt-flaky", fn);
    vi.advanceTimersByTime(11_000);
    await dedupRefresh("codex", "rt-flaky", fn);
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("keeps the rejection per provider", async () => {
    await dedupRefresh("codex", "same", async () => ({ error: "invalid_grant" }));
    const fn = vi.fn(async () => ({ accessToken: "ok" }));
    await dedupRefresh("claude", "same", fn);
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
