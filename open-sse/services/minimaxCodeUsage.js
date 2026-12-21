// Use only the authenticated plan API. The legacy account API required
// a shared client secret and MD5; do not fall back to it.
import { getLeaseToken, isLeaseConnection } from "./minimaxCodeLease.js";

const SITES = {
  "minimax-code": "https://www.minimaxi.com",
  "minimax-code-global": "https://platform.minimax.io",
};

const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (o, k) => (typeof o?.[k] === "string" && o[k].trim() ? o[k].trim() : undefined);

/** Read a membership answer (or workspace entry) as mcode does. */
export function parseMembership(e) {
  const d = obj(e?.data);
  const pick = (k) => e?.[k] ?? d?.[k];
  const s = (k) => (typeof pick(k) === "string" && pick(k).trim() ? pick(k).trim() : undefined);
  const has = typeof pick("has_token_plan") === "boolean" ? pick("has_token_plan") : undefined;
  const ends = num(pick("token_plan_expires_at"));
  const sum = obj(e?.op_credit_summary) ?? obj(d?.op_credit_summary);
  const bal = str(sum, "total_remaining_amount") ?? (() => {
    const v = pick("opcredit_balance");
    return typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" && Number.isFinite(v) ? String(v) : undefined;
  })();
  return {
    ...(has !== undefined ? { hasTokenPlan: has } : {}),
    ...(s("op_group_id") ? { opGroupId: s("op_group_id") } : {}),
    ...(s("token_plan_tier") ? { tier: s("token_plan_tier") } : {}),
    ...(ends > 0 ? { expiresAt: ends } : {}),
    ...(bal !== undefined ? { balance: bal } : {}),
  };
}

/** Parse coding_plan/remains into {name, used%, remaining%, resetAt} windows. */
export function parsePlanWindows(body) {
  const br = obj(body?.base_resp);
  if (br && typeof br.status_code === "number" && br.status_code !== 0) {
    throw new Error(str(br, "status_msg") ?? `MiniMax said ${br.status_code}`);
  }
  if (!br && !Array.isArray(body?.model_remains)) throw new Error("no plan in the reply");
  const ms = (n) => (n < 1e12 ? n * 1000 : n);
  const zero = (v) => num(v) === 0;
  const out = [];
  for (const k of Array.isArray(body.model_remains) ? body.model_remains : []) {
    const name = String(k?.model_name ?? "").trim();
    if (!name || (num(k.current_interval_status) === 3 && num(k.current_weekly_status) === 3 && zero(k.current_interval_total_count) && zero(k.current_weekly_total_count))) continue;
    const general = name.toLowerCase() === "general";
    for (const x of [
      { left: num(k.current_interval_remaining_percent), status: num(k.current_interval_status) ?? 0, start: num(k.start_time) ?? 0, end: num(k.end_time) ?? 0, week: false },
      { left: num(k.current_weekly_remaining_percent), status: num(k.current_weekly_status) ?? 0, start: num(k.weekly_start_time) ?? 0, end: num(k.weekly_end_time) ?? 0, week: true },
    ]) {
      if (x.status === 3 || (x.left === undefined && x.status !== 2)) continue;
      const left = x.status === 2 ? 0 : Math.max(0, Math.min(100, x.left));
      let span = 0;
      if (x.start > 0 && x.end > x.start) span = ms(x.end) - ms(x.start);
      else if (x.week) span = 7 * 86400_000;
      const label = x.week ? "7 days"
        : span > 86400_000 && span % 86400_000 === 0 ? `${span / 86400_000} days`
        : span >= 3600_000 && span % 3600_000 === 0 ? `${span / 3600_000} hours`
        : span > 0 ? `${Math.floor(span / 60_000)} minutes`
        : "Allowance";
      const windowName = general ? label : `${name[0].toUpperCase() + name.slice(1)} · ${label}`;
      out.push({
        name: windowName,
        used: 100 - left,
        total: 100,
        remaining: left,
        remainingPercentage: left,
        resetAt: x.end > 0 ? new Date(ms(x.end)).toISOString() : null,
      });
    }
  }
  return out;
}

/**
 * Usage handler (USAGE_HANDLERS shape): credits balance, plan, and M Plan
 * windows for one connection. Returns { quotas, user } for the dashboard's
 * parseQuotaData; a refused sign-in becomes an auth-expired message so the
 * route force-refreshes and retries once.
 */
export async function getMiniMaxCodeUsage(connection) {
  const site = SITES[connection.provider];
  // Lease connections store no token — borrow one from the desktop broker;
  // if the app isn't running, usage falls back to the plain "not implemented"
  // message below instead of surfacing a broker error.
  let access = connection.accessToken;
  if (!access && isLeaseConnection(connection)) {
    try {
      access = (await getLeaseToken(connection)).accessToken;
    } catch {
      access = null;
    }
  }
  if (!site || !access) return { message: `Usage API not implemented for ${connection.provider}` };

  try {
    const group = str(connection.providerSpecificData || {}, "opGroupId");
    const res = await fetch(`${site}/v1/api/openplatform/coding_plan/remains`, {
      headers: { Accept: "application/json", Authorization: `Bearer ${access}`, ...(group ? { "X-Group-Id": group } : {}) },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 || res.status === 403) {
      return { message: "MiniMax Code sign-in expired — unauthorized, please re-authorize" };
    }
    if (!res.ok) return { message: `MiniMax usage unavailable (HTTP ${res.status})` };
    const data = await res.json();
    const m = parseMembership(data);
    const windows = parsePlanWindows(data);
    const quotas = {};
    if (m.balance !== undefined) {
      const n = Number(m.balance);
      quotas["Credits"] = {
        used: 0,
        total: Number.isFinite(n) ? n : 0,
        isCreditBalance: true,
        currency: "credits",
      };
    }
    for (const window of windows) quotas[window.name] = window;
    if (Object.keys(quotas).length === 0) {
      quotas["Plan"] = { name: "Plan", used: 0, total: 0, resetAt: null, message: m.hasTokenPlan === false ? "Free account (no M Plan)" : "No usage data returned" };
    }

    return {
      quotas,
      plan: m.tier ? `M Plan ${m.tier}` : m.hasTokenPlan || windows.length ? "M Plan" : m.hasTokenPlan === false ? "Free" : undefined,
      ...(m.expiresAt > 0 ? { planExpiresAt: new Date(m.expiresAt < 1e12 ? m.expiresAt * 1000 : m.expiresAt).toISOString() } : {}),
      user: str(connection.providerSpecificData || {}, "realUserID") || null,
    };
  } catch {
    return { message: "MiniMax usage unavailable" };
  }
}
