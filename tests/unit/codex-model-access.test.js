import { afterEach, describe, expect, it, vi } from "vitest";
import { checkFallbackError } from "../../open-sse/services/accountFallback.js";
import { classifyInferenceError } from "../../open-sse/services/inferenceError.js";

afterEach(() => vi.unstubAllEnvs());

describe("Codex identity", () => {
  it.each([
    [undefined, "0.177.4"], ["0.169.0", "0.169.0"], ["v0.169.0", "0.177.4"],
    ["0.169.0\r\nextra: bad", "0.177.4"], ["0.169", "0.177.4"],
  ])("uses validated CODEX_CLI_VERSION (%j)", async (value, expected) => {
    vi.stubEnv("CODEX_CLI_VERSION", value);
    vi.resetModules();
    const { default: { transport } } = await import("../../open-sse/providers/registry/codex.js");
    expect(transport.cliVersion).toBe(expected);
    expect(transport.headers).toMatchObject({ version: expected, "User-Agent": `codex_cli_rs/${expected}` });
  });
});

describe("Codex catalog rejections", () => {
  it.each([{ code: "model_not_found" }, { subreason: "model_not_in_accessible_catalog" }])(
    "classifies %j before quota wording", fields => {
      const body = { error: { ...fields, message: "quota exhausted" } };
      expect(checkFallbackError(400, body, 3, "codex")).toEqual({
        shouldFallback: true, cooldownMs: 21600000, modelScoped: true, modelUnavailable: true,
      });
      expect(classifyInferenceError({ status: 400, body, provider: "codex" })).toEqual({
        category: "bad_request", rateLimitResetAt: null,
      });
    });

  it("preserves ordinary validation errors and rate limits", () => {
    expect(checkFallbackError(400, { error: { message: "model_not_found" } }, 0, "codex"))
      .toEqual({ shouldFallback: false, cooldownMs: 0, requestScoped: true });
    expect(checkFallbackError(429, { error: { code: "model_not_found" } }, 0, "codex"))
      .toEqual({ shouldFallback: true, cooldownMs: 2000, newBackoffLevel: 1 });
  });

  it.each([["12000", 12000], ["-5", 21600000], ["invalid", 21600000]])(
    "reads the configured catalog cooldown (%s)", async (value, expected) => {
      vi.stubEnv("CODEX_MODEL_UNAVAILABLE_COOLDOWN_MS", value);
      vi.resetModules();
      const { checkFallbackError: check } = await import("../../open-sse/services/accountFallback.js");
      expect(check(400, { error: { code: "model_not_found" } }, 0, "codex").cooldownMs).toBe(expected);
    });
});
