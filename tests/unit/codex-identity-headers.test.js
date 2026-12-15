import { afterEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock }));

import codexProvider from "../../open-sse/providers/registry/codex.js";
import { codexIdentityHeaders, getCodexAccountId } from "../../open-sse/utils/codexIdentity.js";
import { getCodexUsage, getCodexRateLimitResetCredits, consumeCodexRateLimitResetCredit } from "../../open-sse/services/usage/codex.js";

const identity = codexProvider.transport.headers;
const psd = { chatgptAccountId: "acct-chatgpt", accountId: "acct-legacy" };

afterEach(() => fetchMock.mockReset());

describe("Codex identity headers", () => {
  it("uses the executor's account precedence", () => {
    expect(getCodexAccountId({ workspaceId: "ws", ...psd })).toBe("ws");
    expect(getCodexAccountId(psd)).toBe("acct-chatgpt");
    expect(getCodexAccountId({})).toBeNull();
  });

  it("carries the CLI identity and the account binding", () => {
    expect(codexIdentityHeaders(psd)).toEqual({ ...identity, "ChatGPT-Account-ID": "acct-chatgpt" });
    expect(codexIdentityHeaders(null)).toEqual(identity);
  });

  it("sends them on usage, reset-credit lookup and redeem calls", async () => {
    fetchMock.mockImplementation(async () => new Response("{}", { status: 200 }));
    await getCodexUsage("tok", null, psd);
    await getCodexRateLimitResetCredits("tok", null, psd).catch(() => {});
    await consumeCodexRateLimitResetCredit("tok", "redeem-1", null, psd).catch(() => {});
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const [, init] of fetchMock.mock.calls) {
      expect(init.headers).toMatchObject({ ...identity, "ChatGPT-Account-ID": "acct-chatgpt", Authorization: "Bearer tok" });
    }
  });
});
