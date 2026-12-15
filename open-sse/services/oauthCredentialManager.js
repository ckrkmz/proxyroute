import {
  getRefreshLeadMs,
  isUnrecoverableRefreshError,
  refreshTokenByProvider,
} from "./tokenRefresh.js";
import { PROVIDER_OAUTH } from "../providers/index.js";

// Single source: codex.oauth.maxRefreshAgeMs (8 days) — proactive refresh window
export const CODEX_MAX_REFRESH_AGE_MS = PROVIDER_OAUTH["codex"]?.maxRefreshAgeMs;

const refreshLocks = new Map();

function parseTimeMs(value) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value === "number") {
    return value < 1e12 ? value * 1000 : value;
  }

  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : null;
}

function toExpiresAt(expiresIn, nowMs = Date.now()) {
  if (!expiresIn) return null;
  return new Date(nowMs + expiresIn * 1000).toISOString();
}

export function getCredentialExpiryMs(credentials) {
  return parseTimeMs(credentials?.expiresAt ?? credentials?.tokenExpiresAt);
}

export function getCredentialLastRefreshMs(credentials) {
  return parseTimeMs(
    credentials?.lastRefreshAt ??
    credentials?.lastRefresh ??
    credentials?.providerSpecificData?.lastRefreshAt
  );
}

export function isCodexRefreshStale(credentials, nowMs = Date.now(), maxAgeMs = CODEX_MAX_REFRESH_AGE_MS) {
  const lastRefreshMs = getCredentialLastRefreshMs(credentials);
  return !lastRefreshMs || nowMs - lastRefreshMs >= maxAgeMs;
}

export function shouldRefreshCredentials(provider, credentials, nowMs = Date.now()) {
  if (!credentials) return false;

  const expiresAtMs = getCredentialExpiryMs(credentials);
  if (expiresAtMs !== null && expiresAtMs - nowMs < getRefreshLeadMs(provider)) {
    return true;
  }

  // Proactive stale refresh for providers declaring oauth.maxRefreshAgeMs (e.g. codex)
  const maxAgeMs = PROVIDER_OAUTH[provider]?.maxRefreshAgeMs;
  if (maxAgeMs && credentials.refreshToken && isCodexRefreshStale(credentials, nowMs, maxAgeMs)) {
    return true;
  }

  return false;
}

export function mergeProviderSpecificData(existing, next) {
  if (!next || typeof next !== "object") return existing;
  return {
    ...(existing || {}),
    ...next,
  };
}

export function mergeRefreshedCredentials(provider, currentCredentials, refreshedCredentials, nowMs = Date.now()) {
  if (!refreshedCredentials) return null;
  if (isUnrecoverableRefreshError(refreshedCredentials)) return refreshedCredentials;

  const next = {};
  const nowIso = new Date(nowMs).toISOString();

  if (refreshedCredentials.accessToken) next.accessToken = refreshedCredentials.accessToken;
  if (refreshedCredentials.apiKey) next.apiKey = refreshedCredentials.apiKey;
  if (refreshedCredentials.token) next.token = refreshedCredentials.token;

  const refreshToken = refreshedCredentials.refreshToken ?? currentCredentials?.refreshToken;
  if (refreshToken) next.refreshToken = refreshToken;

  const idToken = refreshedCredentials.idToken ?? currentCredentials?.idToken;
  if (idToken) next.idToken = idToken;

  if (refreshedCredentials.expiresIn) {
    next.expiresIn = refreshedCredentials.expiresIn;
    next.expiresAt = toExpiresAt(refreshedCredentials.expiresIn, nowMs);
  } else if (refreshedCredentials.expiresAt) {
    next.expiresAt = refreshedCredentials.expiresAt;
  }

  if (refreshedCredentials.projectId) next.projectId = refreshedCredentials.projectId;

  if (refreshedCredentials.providerSpecificData) {
    next.providerSpecificData = mergeProviderSpecificData(
      currentCredentials?.providerSpecificData,
      refreshedCredentials.providerSpecificData
    );
  }

  if (refreshedCredentials.copilotToken) next.copilotToken = refreshedCredentials.copilotToken;
  if (refreshedCredentials.copilotTokenExpiresAt) {
    next.copilotTokenExpiresAt = refreshedCredentials.copilotTokenExpiresAt;
  }

  // trackRefreshAt providers (e.g. codex) always stamp lastRefreshAt for staleness tracking
  if (
    PROVIDER_OAUTH[provider]?.trackRefreshAt ||
    next.accessToken ||
    next.apiKey ||
    next.token ||
    next.refreshToken ||
    next.copilotToken
  ) {
    next.lastRefreshAt = refreshedCredentials.lastRefreshAt || nowIso;
  }

  return next;
}

function getRefreshLockKey(provider, credentials) {
  const stableId =
    credentials?.connectionId ||
    credentials?.id ||
    credentials?.email ||
    credentials?.name ||
    credentials?.refreshToken?.slice?.(-16) ||
    "default";
  return `${provider}:${stableId}`;
}

export async function withCredentialRefreshLock(provider, credentials, refreshFn) {
  const key = getRefreshLockKey(provider, credentials);
  const existing = refreshLocks.get(key);
  if (existing) return existing;

  const pending = Promise.resolve()
    .then(refreshFn)
    .finally(() => {
      refreshLocks.delete(key);
    });

  refreshLocks.set(key, pending);
  return pending;
}

export async function refreshProviderCredentials(provider, credentials, log) {
  if (!credentials) return null;

  return withCredentialRefreshLock(provider, credentials, async () => {
    const refreshed = await refreshTokenByProvider(provider, credentials, log);
    return mergeRefreshedCredentials(provider, credentials, refreshed);
  });
}

// Optional persistence hook (registered by the app layer). open-sse stays DB-agnostic.
// load(connectionId) → stored connection | null; save(connectionId, refreshed, current) → void
let credentialStore = null;

export function setCredentialStore(store) {
  credentialStore = store && typeof store === "object" ? store : null;
}

function connectionIdOf(credentials) {
  return credentials?.connectionId || credentials?.id || null;
}

/**
 * Refresh after the upstream rejected `credentials` (401/403).
 *
 * Concurrent rejections for one connection share a single refresh. Inside the lock the
 * stored connection is re-read first: when another request (or process) already rotated
 * the tokens, those are adopted instead of spending the stale refresh token again —
 * rotating-RT providers revoke the whole session on reuse. A successful refresh is
 * persisted before the lock is released so the next waiter sees it.
 *
 * The lock key is namespaced ("reactive:") so a refreshFn that takes the plain
 * provider lock itself (codex → refreshProviderCredentials) cannot deadlock on it.
 */
export async function refreshRejectedCredentials(provider, credentials, refreshFn, log) {
  if (!credentials || typeof refreshFn !== "function") return null;
  const rejectedAccessToken = credentials.accessToken;

  return withCredentialRefreshLock(`reactive:${provider}`, credentials, async () => {
    const connectionId = connectionIdOf(credentials);
    let latest = null;
    if (connectionId && credentialStore?.load) {
      try { latest = await credentialStore.load(connectionId); } catch { latest = null; }
    }

    if (latest?.accessToken && rejectedAccessToken && latest.accessToken !== rejectedAccessToken) {
      log?.info?.("TOKEN", `${provider} adopted tokens refreshed elsewhere`);
      const adopted = { accessToken: latest.accessToken };
      if (latest.refreshToken) adopted.refreshToken = latest.refreshToken;
      const expiresAt = latest.expiresAt ?? latest.tokenExpiresAt;
      if (expiresAt) adopted.expiresAt = expiresAt;
      if (latest.lastRefreshAt) adopted.lastRefreshAt = latest.lastRefreshAt;
      return adopted;
    }
    if (latest?.refreshToken && latest.refreshToken !== credentials.refreshToken) {
      credentials.refreshToken = latest.refreshToken;
    }

    const refreshed = await refreshFn();
    if (connectionId && credentialStore?.save && (refreshed?.accessToken || refreshed?.copilotToken)) {
      try {
        await credentialStore.save(connectionId, refreshed, credentials);
      } catch (error) {
        log?.warn?.("TOKEN", `${provider} refreshed credentials not persisted: ${error?.message || error}`);
      }
    }
    return refreshed;
  });
}
