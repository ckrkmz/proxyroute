import { createHash } from "node:crypto";

const REFRESH_RESULT_TTL_MS = 10_000;
const MAX_REJECTED_TOKENS = 500;
const refreshDedupCache = new Map();
// Refresh tokens the provider rejected for good (invalid/reused). Sending one
// again can make the provider revoke the whole token family, so every caller
// (usage polling, model catalog, inference) gets the stored rejection instead.
// Keyed by a hash so the dead token itself is not kept; a re-auth brings a new token.
const rejectedTokens = new Map();

function isPermanentFailure(result) {
  return result?.error === "unrecoverable_refresh_error" || result?.error === "refresh_token_reused" ||
    result?.error === "invalid_request" || result?.error === "invalid_grant";
}

function rejectedKey(provider, token) {
  return `${provider}:${createHash("sha256").update(token).digest("hex")}`;
}

function rememberRejected(key, result) {
  rejectedTokens.delete(key);
  rejectedTokens.set(key, result);
  if (rejectedTokens.size > MAX_REJECTED_TOKENS) rejectedTokens.delete(rejectedTokens.keys().next().value);
}

export function _resetRejectedRefreshTokens() {
  rejectedTokens.clear();
  refreshDedupCache.clear();
}

export async function dedupRefresh(provider, oldToken, fn, log) {
  if (!oldToken) return fn();
  const deadKey = rejectedKey(provider, oldToken);
  const rejected = rejectedTokens.get(deadKey);
  if (rejected) {
    log?.warn?.("TOKEN_REFRESH", `Skipping refresh for ${provider}: refresh token was rejected; re-authorize the connection`);
    return rejected;
  }
  const key = `${provider}:${oldToken}`;
  const hit = refreshDedupCache.get(key);
  if (hit) {
    if (hit.promise) {
      log?.info?.("TOKEN_REFRESH", `Reusing in-flight refresh for ${provider}`);
      return hit.promise;
    }
    if (hit.expiresAt > Date.now()) {
      log?.info?.("TOKEN_REFRESH", `Reusing recent refresh result for ${provider}`);
      return hit.result;
    }
    refreshDedupCache.delete(key);
  }
  const promise = (async () => {
    try {
      const result = await fn();
      if (isPermanentFailure(result)) rememberRejected(deadKey, result);
      refreshDedupCache.set(key, { result, expiresAt: Date.now() + REFRESH_RESULT_TTL_MS });
      return result;
    } catch (err) {
      refreshDedupCache.delete(key);
      throw err;
    }
  })();
  refreshDedupCache.set(key, { promise });
  return promise;
}
