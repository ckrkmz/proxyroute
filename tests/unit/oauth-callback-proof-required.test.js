/**
 * R1-3: an authorization-code exchange must carry the server proof issued with
 * the authorization URL, so a pasted callback from another login attempt (login
 * fixation) is refused. Explicit token imports and proxy-registered flows keep
 * working without one.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { exchangeTokens } from "@/lib/oauth/providers";
import { createProviderCallbackProof } from "@/lib/auth/dashboardSession";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body, init) => ({
      status: init?.status || 200,
      body,
      json: async () => body,
    }),
  },
}));

vi.mock("@/lib/oauth/providers", () => ({
  getProvider: vi.fn(),
  generateAuthData: vi.fn(),
  exchangeTokens: vi.fn(),
  requestDeviceCode: vi.fn(),
  pollForToken: vi.fn(),
  extractCodexAccountInfo: vi.fn(() => ({})),
}));

vi.mock("@/models", () => ({
  createProviderConnection: vi.fn(async (d) => ({ id: "conn-1", ...d })),
}));

vi.mock("open-sse/shared/mimoAccount.js", () => ({
  readDesktopPassToken: vi.fn(async () => ({ passToken: "pt-abc", userId: "u1", cUserId: "c1" })),
}));

vi.mock("@/lib/oauth/utils/ideDetect", () => ({ detectIdeInstalled: vi.fn() }));

const sessions = new Map();
const stopped = { count: 0 };

vi.mock("@/lib/oauth/utils/server", () => {
  const notUsed = () => { throw new Error("unexpected helper"); };
  const noop = () => {};
  return {
    startCodexProxy: notUsed, stopCodexProxy: noop, registerCodexSession: noop,
    getCodexSessionStatus: () => null, clearCodexSession: noop,
    startXaiProxy: notUsed, stopXaiProxy: noop, registerXaiSession: noop,
    getXaiSessionStatus: () => null, clearXaiSession: noop,
    startTraeProxy: notUsed, stopTraeProxy: noop, registerTraeSession: noop,
    getTraeSessionStatus: () => null, clearTraeSession: noop,
    startWindsurfProxy: notUsed, stopWindsurfProxy: noop, registerWindsurfSession: noop,
    getWindsurfSessionStatus: () => null, clearWindsurfSession: noop,
    startZedProxy: notUsed, stopZedProxy: noop, registerZedSession: noop,
    getZedSessionStatus: () => null, clearZedSession: noop,
    startXiaomiMimoProxy: notUsed,
    stopXiaomiMimoProxy: () => { stopped.count += 1; },
    registerXiaomiMimoSession: () => {},
    getXiaomiMimoSessionStatus: (state) => {
      const s = sessions.get(state);
      return s ? { status: s.status, result: s.result || null, error: s.error || null } : null;
    },
    clearXiaomiMimoSession: (state) => { sessions.delete(state); },
  };
});

const { GET, POST } = await import("../../src/app/api/oauth/[provider]/[action]/route.js");


const FLOW = { redirectUri: "http://localhost:20128/callback", codeVerifier: "verifier-fixture", state: "state-fixture" };

const exchange = (provider, body) =>
  POST(
    new Request(`http://localhost/api/oauth/${provider}/exchange`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
    { params: Promise.resolve({ provider, action: "exchange" }) },
  );

describe("OAuth code exchange requires the callback proof", () => {
  beforeEach(() => {
    vi.mocked(exchangeTokens).mockReset();
    vi.mocked(exchangeTokens).mockResolvedValue({ accessToken: "at", refreshToken: "rt", expiresIn: 3600 });
  });

  it("refuses a manual code exchange without a proof", async () => {
    const res = await exchange("claude", { code: "c", ...FLOW });
    expect(res.status).toBe(400);
    expect(exchangeTokens).not.toHaveBeenCalled();
  });

  it("refuses a code exchange whose state differs from the proven attempt", async () => {
    const callbackProof = await createProviderCallbackProof(new Request("http://localhost/"), { provider: "claude", ...FLOW });
    const res = await exchange("claude", { code: "c", ...FLOW, state: "attacker-state", callbackProof });
    expect(res.status).toBe(400);
    expect(exchangeTokens).not.toHaveBeenCalled();
  });

  it("accepts a code exchange with a matching proof", async () => {
    const callbackProof = await createProviderCallbackProof(new Request("http://localhost/"), { provider: "claude", ...FLOW });
    const res = await exchange("claude", { code: "c", ...FLOW, callbackProof });
    expect(res.status).toBe(200);
    expect(exchangeTokens).toHaveBeenCalledOnce();
  });

  it("keeps explicit access-token imports working", async () => {
    const res = await exchange("codex", { code: "eyJhbGciOiJub25lIn0.eyJlbWFpbCI6ImFAYi5jIn0.", state: null, ...FLOW });
    expect(res.status).toBe(200);
  });

  it("keeps the Zed proxy-session exchange working", async () => {
    const res = await exchange("zed", { code: "http://127.0.0.1:1234/?user_id=1&access_token=x", ...FLOW });
    expect(res.status).toBe(200);
  });

  it("keeps a pasted Kimchi browser token working", async () => {
    const res = await exchange("kimchi", { code: "kimchi-token", redirectUri: FLOW.redirectUri, state: null });
    expect(res.status).toBe(200);
  });
});
