import { proxyAwareFetch } from "../../../open-sse/utils/proxyFetch.js";
import { providerUrlPolicyError } from "./providerUrlPolicy.js";

const DEFAULT_TEST_URL = "https://www.google.com/";
const DEFAULT_TIMEOUT_MS = 8000;

export async function testProxyUrl({ proxyUrl, testUrl, timeoutMs } = {}) {
  if (typeof proxyUrl !== "string" || !proxyUrl.trim()) {
    return { ok: false, status: 400, error: "proxyUrl is required" };
  }

  const suppliedTarget = typeof testUrl === "string" && testUrl.trim();
  const url = suppliedTarget || DEFAULT_TEST_URL;
  const timeout = Number(timeoutMs);
  const signal = AbortSignal.timeout(Number.isFinite(timeout) && timeout > 0 ? Math.max(1, Math.floor(Math.min(timeout, 30000))) : DEFAULT_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    // The fixed health target is trusted. A dashboard-supplied target must
    // pass the same destination policy and CONNECT protections as inference.
    const response = await proxyAwareFetch(url, {
      method: "HEAD", redirect: "manual", signal, singleAttempt: true,
      headers: { "User-Agent": "ProxyRoute" },
    }, { enabled: true, url: proxyUrl, strictProxy: true, guardProviderUrl: Boolean(suppliedTarget) });
    await response.body?.cancel().catch(() => {});
    const ok = response.ok || (!suppliedTarget && response.status >= 300 && response.status < 400);
    return {
      ok, status: response.status, statusText: response.statusText,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (error) {
    const blocked = providerUrlPolicyError(error);
    if (blocked) return { ok: false, status: 400, error: blocked };
    return {
      ok: false, status: 502,
      error: signal.aborted ? "Proxy test timed out" : "Proxy request failed",
    };
  }
}
