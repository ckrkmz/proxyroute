// Regression: an unmatched 4xx (a request-scoped failure) used to hit the
// transient-cooldown default, which locked the account for 30s and — with a
// single connection — answered every other request in that window with a copy of
// the first error. A 400 "maximum context length" from one session therefore
// looked like the same failure in unrelated sessions.
import { describe, expect, it } from "vitest";
import { parseUpstreamError } from "../../open-sse/utils/error.js";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { BACKOFF_CONFIG, MAX_RATE_LIMIT_COOLDOWN_MS } from "../../open-sse/config/errorConfig.js";

describe("checkFallbackError — request-scoped vs account-scoped failures", () => {
  it("does not cool the account down for a 400 caused by the request", () => {
    const result = checkFallbackError(400, JSON.stringify({
      error: {
        message: "This model's maximum context length is 1048576 tokens. However, you requested 1186139 tokens",
        type: "invalid_request_error",
      },
    }));

    expect(result).toEqual({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
  });

  it("still falls back for account-scoped statuses", () => {
    for (const status of [401, 402, 403, 404, 408, 429, 504]) {
      expect(checkFallbackError(status, "nope").shouldFallback).toBe(true);
    }
  });

  it("still honours rate-limit / quota wording on any 4xx", () => {
    expect(checkFallbackError(400, "rate limit reached").shouldFallback).toBe(true);
    expect(checkFallbackError(422, "quota exceeded").shouldFallback).toBe(true);
  });

  it.each([
    "You have insufficient credits to make this request. Please purchase more credits to continue using the service.",
    "INSUFFICIENT CREDITS",
    "Insufficient credit balance",
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "CREDIT BALANCE IS TOO LOW",
  ])("falls back with backoff for a 400 credit error: %s", (message) => {
    expect(checkFallbackError(400, message)).toEqual({
      shouldFallback: true, cooldownMs: 2000, newBackoffLevel: 1,
    });
    expect(checkFallbackError(400, message, 1)).toEqual({
      shouldFallback: true, cooldownMs: 4000, newBackoffLevel: 2,
    });
  });

  it.each(["capacity", "overloaded"])(
    "does not cool the account down for a 400 that only mentions %s", (word) => {
      const body = JSON.stringify({ error: {
        message: `Invalid value for 'tools[0].description': 'check the ${word} of the cluster' is too long`,
        type: "invalid_request_error",
      } });
      expect(checkFallbackError(400, body)).toEqual({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
      expect(checkFallbackError(422, body).shouldFallback).toBe(false);
    });

  it("still backs off for capacity wording on server and rate-limit statuses", () => {
    expect(checkFallbackError(503, "The model is at capacity").newBackoffLevel).toBe(1);
    expect(checkFallbackError(529, "Overloaded").newBackoffLevel).toBe(1);
    expect(checkFallbackError(429, "no capacity available").newBackoffLevel).toBe(1);
  });

  it("keeps a hard quota exhaustion out of rotation beyond the 429 backoff ceiling", () => {
    const body = JSON.stringify({ error: {
      message: "You exceeded your current quota, please check your plan and billing details.",
      type: "insufficient_quota", code: "insufficient_quota",
    } });
    const result = checkFallbackError(429, body);
    expect(result.shouldFallback).toBe(true);
    expect(result.newBackoffLevel).toBeUndefined();
    expect(result.cooldownMs).toBe(MAX_RATE_LIMIT_COOLDOWN_MS);
    expect(result.cooldownMs).toBeGreaterThan(BACKOFF_CONFIG.max);
  });

  it("keeps the 403 rule for an empty 403 whose default message mentions quota", () => {
    expect(checkFallbackError(403, "You exceeded your current quota").cooldownMs).toBe(2 * 60 * 1000);
  });

  it("does not rotate a malformed request", () => {
    expect(checkFallbackError(400, "improperly formed request").shouldFallback).toBe(false);
  });

  it("does not fall back for an ordinary bad request", () => {
    expect(checkFallbackError(400, "Bad request")).toEqual({
      shouldFallback: false, cooldownMs: 0, requestScoped: true,
    });
  });

  it("keeps the transient cooldown for unmatched server errors", () => {
    const result = checkFallbackError(503, "upstream exploded");

    expect(result.shouldFallback).toBe(true);
    expect(result.cooldownMs).toBeGreaterThan(0);
  });
});

it.each([["x-ratelimit-reset-requests","1h2s",3602000],["ratelimit-reset","90",90000]])(
  "maps %s into a routing deadline, without rotating validation errors", async (k,v,ms) => {
    const t = Date.now();
    const parse = status => parseUpstreamError(new Response("bad", {status, headers:{[k]:v}}));
    const limited = await parse(429);
    expect(limited.accountWide).toBe(true);
    expect(limited.resetsAtMs).toBeGreaterThanOrEqual(t+ms);
    expect(limited.resetsAtMs).toBeLessThanOrEqual(Date.now()+ms);
    expect((await parse(400)).resetsAtMs).toBeUndefined();
  });
