import { describe, it, expect } from "vitest";

import { redactDetails } from "@/lib/observability/logPrivacy";

describe("request-details redaction", () => {
  it("removes conversation payloads but keeps metadata", () => {
    const details = [{
      id: "abc",
      provider: "opencode",
      model: "deepseek-v4-flash-free",
      timestamp: "2026-08-05T00:00:00Z",
      status: "success",
      tokens: { prompt_tokens: 10, completion_tokens: 5 },
      request: { messages: [{ role: "user", content: "secret prompt" }] },
      providerRequest: { messages: [{ role: "user", content: "secret prompt" }] },
      providerResponse: { choices: [{ message: { content: "secret answer" } }] },
      response: { content: "secret answer" },
    }];
    const out = redactDetails(details)[0];
    expect(out.id).toBe("abc");
    expect(out.provider).toBe("opencode");
    expect(out.model).toBe("deepseek-v4-flash-free");
    expect(out.tokens).toEqual({ prompt_tokens: 10, completion_tokens: 5 });
    expect(out.request).toEqual({ redacted: true });
    expect(out.providerRequest).toEqual({ redacted: true });
    expect(out.providerResponse).toEqual({ redacted: true });
    expect(out.response).toEqual({ redacted: true });
  });

  it("handles empty details", () => {
    expect(redactDetails([])).toEqual([]);
    expect(redactDetails(null)).toEqual([]);
  });

  it("keeps non-sensitive fields untouched", () => {
    const details = [{ id: "x", status: "error", latency: { total: 100 } }];
    const out = redactDetails(details)[0];
    expect(out.id).toBe("x");
    expect(out.status).toBe("error");
    expect(out.latency).toEqual({ total: 100 });
  });

  it("masks exposed metadata labels and preserves qualified model names", () => {
    const inputs = ["lab/m@preset", "@scope/family/model", "model@20261221", "vendor/model:free", "ns/model (ultra)", "ns/task-7"];
    const visible = redactDetails(inputs.map(model => ({ id: "request-1", model })));
    expect(visible.map(row => row.model)).toEqual(inputs);
    const [hidden] = redactDetails([{
      id: "person@example.invalid", provider: "../provider.txt", model: "ns/prefixsk-fictional-token-1234",
      connectionId: "D:/directory/account.txt", status: "<p>private</p>", timestamp: "2026-12-21T00:00:00Z",
    }]);
    expect(hidden).toMatchObject({ id: "[REDACTED]", provider: "[REDACTED]", model: "[REDACTED]",
      connectionId: "[REDACTED]", status: "[REDACTED]", timestamp: "2026-12-21T00:00:00Z" });
  });
});
