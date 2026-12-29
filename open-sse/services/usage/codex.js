/**
 * Codex (OpenAI) usage handler
 */

import { proxyAwareFetch } from "../../utils/proxyFetch.js";
import { U, toFiniteNumber } from "./shared.js";
import { codexIdentityHeaders } from "../../utils/codexIdentity.js";

import { additionalWindows, monthlyCredits, readCreditBalance, quotaWindows, rateBody, specialSources } from "./codexWindows.js";

// Codex (OpenAI) API config
const CODEX_CONFIG = {
  usageUrl: U("codex").url,
  resetCreditsUrl: U("codex").resetCreditsUrl,
  resetCreditsConsumeUrl: U("codex").resetCreditsConsumeUrl,
};

function toIsoDate(value) {
  if (!value) return null;
  const date = value instanceof Date
    ? value
    : new Date(typeof value === "number" && value < 1e12 ? value * 1000 : value);
  const time = date.getTime();
  return Number.isFinite(time) ? date.toISOString() : null;
}

function errorMessage(value, fallback) {
  if (!value) return fallback;
  if (typeof value === "string") return value;
  if (typeof value.message === "string") return value.message;
  return JSON.stringify(value);
}

export async function getCodexUsage(accessToken, proxyOptions = null, providerSpecificData = null) {
  try {
    const response = await proxyAwareFetch(CODEX_CONFIG.usageUrl, {
      method: "GET",
      headers: {
        ...codexIdentityHeaders(providerSpecificData),
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
      },
    }, proxyOptions);

    if (!response.ok) {
      return response.status === 401
        ? { status: "auth", message: "Codex authentication failed (401)" }
        : { status: "unavailable", message: "Codex quota unavailable" };
    }

    const data = await response.json();
    const normalRateLimit = data.rate_limit || data.rate_limits || data.rate_limits_by_limit_id?.codex || {};
    const sources = specialSources(data);
    const availableResetCredits = Math.max(0, toFiniteNumber(data.rate_limit_reset_credits?.available_count, 0));
    const quotas = quotaWindows(normalRateLimit);
    for (const [prefix, { selected }] of Object.entries(sources)) {
      for (const [slot, row] of Object.entries(quotaWindows(selected))) quotas[prefix + "_" + slot] = row;
    }
    const additional = additionalWindows(data.additional_rate_limits, sources, quotas);
    const monthly = monthlyCredits(data);
    const creditBalance = readCreditBalance(data.credits, monthly);
    const limitReached = rateBody(normalRateLimit)?.limit_reached === true;
    const reviewLimitReached = rateBody(sources.review.selected)?.limit_reached === true;
    const sparkLimitReached = rateBody(sources.spark.selected)?.limit_reached === true;
    const measured = Object.values(quotas).some(row => row.used != null) || additional.length || monthly || creditBalance
      || limitReached || reviewLimitReached || sparkLimitReached;

    return {
      ...(measured ? { measuredAt: new Date().toISOString() }
        : { status: "unavailable", message: "Codex quota unavailable" }),
      additional, monthly, creditBalance,
      plan: data.plan_type || data.summary?.plan || "unknown",
      limitReached, reviewLimitReached, sparkLimitReached,
      resetCredits: { availableCount: availableResetCredits },
      quotas,
    };
  } catch {
    throw new Error("Failed to fetch Codex usage");
  }
}

export async function getCodexRateLimitResetCredits(accessToken, proxyOptions = null, providerSpecificData = null) {
  if (!accessToken) {
    throw new Error("No Codex access token available. Please re-authorize the connection.");
  }

  const headers = {
    ...codexIdentityHeaders(providerSpecificData),
    "Authorization": `Bearer ${accessToken}`,
    "Accept": "application/json",
    "OpenAI-Beta": "codex-1",
  };

  const response = await proxyAwareFetch(CODEX_CONFIG.resetCreditsUrl, {
    method: "GET",
    headers,
  }, proxyOptions);

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const message = errorMessage(data?.message || data?.error || data?.detail, `Codex reset credits API unavailable (${response.status}).`);
    throw Object.assign(new Error(message), { status: response.status });
  }

  const credits = Array.isArray(data?.credits) ? data.credits : [];
  return {
    ...(!Array.isArray(data?.credits) && { unreadable: true }), // not the same as "no credits"
    availableCount: Math.max(0, toFiniteNumber(data?.available_count ?? data?.availableCount, 0)),
    credits: credits.map((credit) => ({
      status: String(credit?.status || "unknown"),
      grantedAt: toIsoDate(credit?.granted_at ?? credit?.grantedAt),
      expiresAt: toIsoDate(credit?.expires_at ?? credit?.expiresAt),
    })),
  };
}

// Consume one Codex rate-limit reset credit (irreversible, spends 1 credit)
export async function consumeCodexRateLimitResetCredit(accessToken, redeemRequestId, proxyOptions = null, providerSpecificData = null) {
  if (!accessToken) {
    throw new Error("No Codex access token available. Please re-authorize the connection.");
  }
  if (!redeemRequestId || typeof redeemRequestId !== "string") {
    throw new Error("A redeem request id is required to consume a Codex reset credit.");
  }

  let response;
  let data = null;
  try {
    response = await proxyAwareFetch(CODEX_CONFIG.resetCreditsConsumeUrl, {
      method: "POST",
      headers: {
        ...codexIdentityHeaders(providerSpecificData),
        "Authorization": `Bearer ${accessToken}`,
        "Accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ redeem_request_id: redeemRequestId }),
      singleAttempt: proxyOptions?.singleAttempt === true, // no automatic resend of an irreversible request
    }, proxyOptions);

    const text = await response.text();
    data = text ? JSON.parse(text) : null;
  } catch (error) {
    throw new Error(`Failed to consume Codex reset credit: ${error.message}`);
  }

  const code = data?.code || null;
  const windowsReset = toFiniteNumber(data?.windows_reset, 0);
  const success = response.ok && (code === "reset" || windowsReset > 0);

  return {
    ok: success,
    noCredit: response.ok && code === "no_credit",
    status: response.status,
    code,
    windowsReset,
    message: data?.message || null,
    raw: data,
  };
}
