import { describe, expect, it } from "vitest";
import { connectionProblem, summarizeProviderAttention } from "../../src/shared/utils/providerAttention.js";

describe("provider attention", () => {
  it("flags lost credentials as auth problems", () => {
    expect(connectionProblem({ testStatus: "expired" })).toBe("auth");
    expect(connectionProblem({ testStatus: "unavailable", errorCode: 401 })).toBe("auth");
    expect(connectionProblem({ testStatus: "active", lastErrorType: "token_refresh_failed" })).toBe("auth");
  });

  it("flags failed tests, ignores cooldowns, healthy and disabled connections", () => {
    expect(connectionProblem({ testStatus: "error", errorCode: 500 })).toBe("error");
    expect(connectionProblem({ testStatus: "unavailable", errorCode: 429 })).toBeNull();
    expect(connectionProblem({ testStatus: "active" })).toBeNull();
    expect(connectionProblem({ testStatus: "expired", isActive: false })).toBeNull();
  });

  it("summarizes per provider without exposing account details", () => {
    const summary = summarizeProviderAttention([
      { provider: "codex", testStatus: "expired", email: "a@b.c", apiKey: "secret" },
      { provider: "codex", testStatus: "error" },
      { provider: "glm", testStatus: "active" },
    ]);
    expect(summary).toEqual({ total: 2, auth: 1, error: 1, providers: [{ provider: "codex", auth: 1, error: 1 }] });
  });
});
