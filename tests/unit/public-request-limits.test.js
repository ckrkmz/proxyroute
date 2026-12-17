import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publicOutputPolicy, chatBodyLimit } from "@/sse/config/publicRequests.js";
import { BaseExecutor } from "open-sse/executors/base.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { assertOutputLimit } from "open-sse/translator/concerns/compatibility.js";

const peer = "local-proxy-fixture";
function request(path, forwarded = true) {
  return new Request("http://localhost/api/v1/" + path, { headers: {
    "x-pr-peer-token": peer, ...(forwarded && { "x-pr-via-proxy": "1" }),
  } });
}
beforeEach(() => {
  vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "api.example.com");
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", peer);
});
afterEach(() => vi.unstubAllEnvs());

it.each([["chat/completions", "max_tokens"], ["responses", "max_output_tokens"], ["messages", "max_tokens"]])(
  "bounds %s output without inventing a reservation for a metered caller", (path, field) => {
    const req = request(path);
    const body = {};
    expect(publicOutputPolicy(req, body, true).error).toContain(field);
    expect(publicOutputPolicy(req, body).limit).toBe(4096);
    expect(body[field]).toBe(4096);
    expect(publicOutputPolicy(req, { [field]: 8192 }).limit).toBe(8192);
    for (const value of [0, -1, 0.5, "8", null, 8193]) {
      expect(publicOutputPolicy(req, { [field]: value }).error).toContain(field);
    }
  });

it("preserves smaller limits, rejects ambiguous caps, and leaves local traffic alone", () => {
  const req = request("chat/completions");
  expect(publicOutputPolicy(req, { max_completion_tokens: 12 }).limit).toBe(12);
  expect(publicOutputPolicy(req, { max_tokens: 8, max_completion_tokens: 12 }).error).toBeTruthy();
  const local = request("chat/completions", false);
  expect(publicOutputPolicy(local, { max_tokens: 32000 })).toEqual({});
  expect(chatBodyLimit(req)).toBe(8 * 1024 ** 2);
  expect(chatBodyLimit(local)).toBe(128 * 1024 ** 2);
  vi.stubEnv("PROXYROUTE_CHAT_MAX_BODY_SIZE", "2mb");
  expect(chatBodyLimit(req)).toBe(2 * 1024 ** 2);
});

it("stops a final transport transform that drops the limit before network dispatch", async () => {
  const executor = new BaseExecutor("test", { baseUrl: "https://example.invalid" });
  executor.transformRequest = () => ({ messages: [] });
  const directFetch = vi.fn();
  await expect(executor.execute({ model: "test", credentials: {}, body: { max_tokens: 42 },
    publicOutputLimit: 42, publicFormat: FORMATS.OPENAI, directFetch })).rejects.toMatchObject({
    status: 400, code: "unsupported_feature", requestScoped: true,
  });
  expect(directFetch).not.toHaveBeenCalled();
  expect(() => assertOutputLimit({ max_output_tokens: 43 }, FORMATS.OPENAI_RESPONSES, 42)).toThrow();
  expect(() => assertOutputLimit({ generationConfig: { maxOutputTokens: 42 } }, FORMATS.GEMINI, 42)).not.toThrow();
});
