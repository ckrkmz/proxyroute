"use client";

import { useMemo, useState } from "react";
import { SegmentBar } from "@/shared/components/charts";
import { getCurrentLocale, useTf } from "@/i18n/runtime";
import { formatResetTime, getRemainingPercentage } from "./utils";

const PAGE_SIZE = 10;

export function CodexBalance({ balance }) {
  const tf = useTf();
  if (!balance) return null;
  const { amount, unit, unlimited } = balance;
  const locale = getCurrentLocale();
  return (
    <div className="mb-1 text-[12px] text-text-main">
      {amount > 0 && <div>{unit === "credits"
        ? tf("Remaining credits · {amount}", { amount: Math.round(amount).toLocaleString(locale) })
        : tf("Remaining balance · {amount}", {
          amount: amount.toLocaleString(locale, { style: "currency", currency: "USD", currencyDisplay: "code" }),
        })}</div>}
      {unlimited && <div>{tf("Credits · Unlimited")}</div>}
    </div>
  );
}

/**
 * Format reset time display (Today, 12:00 PM)
 */
function formatResetTimeDisplay(resetTime) {
  if (!resetTime) return null;

  try {
    const date = new Date(resetTime);
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    let dayStr = "";
    if (date >= today && date < tomorrow) {
      dayStr = "Today";
    } else if (date >= tomorrow && date < new Date(tomorrow.getTime() + 24 * 60 * 60 * 1000)) {
      dayStr = "Tomorrow";
    } else {
      dayStr = date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    }

    const timeStr = date.toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    });

    return `${dayStr}, ${timeStr}`;
  } catch {
    return null;
  }
}

/**
 * Get color classes based on remaining percentage
 */
function getColorClasses(remainingPercentage) {
  if (remainingPercentage > 70) {
    return {
      text: "text-success",
      bg: "bg-success",
      bgLight: "bg-success/10",
      emoji: "🟢",
    };
  }

  if (remainingPercentage >= 30) {
    return {
      text: "text-brand-500",
      bg: "bg-brand-500",
      bgLight: "bg-brand-500/10",
      emoji: "🟡",
    };
  }

  return {
    text: "text-danger",
    bg: "bg-danger",
    bgLight: "bg-danger/10",
    emoji: "🔴",
  };
}

function sortQuotas(quotas, sortMode) {
  if (sortMode === "remaining-asc") {
    return [...quotas].sort((a, b) => a.remaining - b.remaining || a.name.localeCompare(b.name));
  }

  if (sortMode === "remaining-desc") {
    return [...quotas].sort((a, b) => b.remaining - a.remaining || a.name.localeCompare(b.name));
  }

  return quotas;
}

/**
 * Quota Table Component - Table-based display for quota data
 */
export default function QuotaTable({
  quotas = [],
  compact = false,
  sortMode = "default",
  showSortLabel = false,
  onHideQuota = null,
}) {
  const tf = useTf();
  const [selection, setSelection] = useState(null);

  const normalizedQuotas = useMemo(
    () => quotas.map((quota, index) => ({
      ...quota,
      index,
      remaining: quota.usedPercent == null ? getRemainingPercentage(quota) : quota.remaining,
    })),
    [quotas],
  );

  const sortedQuotas = useMemo(
    () => sortQuotas(normalizedQuotas, sortMode),
    [normalizedQuotas, sortMode],
  );

  const totalPages = Math.max(1, Math.ceil(sortedQuotas.length / PAGE_SIZE));

  const page = selection?.quotas === quotas && selection.sortMode === sortMode
    ? Math.min(selection.page, totalPages) : 1;
  const setPage = next => setSelection({ quotas, sortMode, page: next });

  if (!quotas || quotas.length === 0) {
    return null;
  }

  const currentPageRows = sortedQuotas.slice(
    (page - 1) * PAGE_SIZE,
    page * PAGE_SIZE,
  );
  const pageStart = sortedQuotas.length === 0 ? 0 : (page - 1) * PAGE_SIZE + 1;
  const pageEnd = Math.min(page * PAGE_SIZE, sortedQuotas.length);

  const cellPad = compact ? "py-1 px-1.5" : "py-2 px-3";
  const nameText = compact ? "text-[11px]" : "text-[13px]";
  const resetPrimary = compact ? "text-[11px]" : "text-[13px]";
  const resetSecondary = compact ? "text-[10px] leading-tight" : "text-[12px]";
  const sortLabel = "Sorted by account remaining";
  const hasHideAction = typeof onHideQuota === "function";

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] text-text-muted">
          {tf(sortedQuotas.length === 1 ? "{count} quota" : "{count} quotas", { count: sortedQuotas.length })}
        </div>
        {showSortLabel && (
          <div className="rounded-[6px] border border-border bg-bg-alt px-2 py-1 text-[10px] text-text-muted bg-surface-2">
            {sortLabel}
          </div>
        )}
      </div>

      <div className="@container space-y-px">
        {currentPageRows.map((quota) => {
          const codex = quota.usedPercent != null;
          const period = codex && tf(quota.period);
          const displayName = codex ? (quota.prefix ? `${quota.prefix} (${period})` : period) : quota.name;
          const hideLabel = tf("Hide quota {name}", { name: displayName });
          const layout = codex
            ? "grid grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)_auto] @min-[400px]:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)_minmax(0,1.2fr)_auto] gap-x-2 gap-y-1"
            : "flex gap-2";
          const isUnlimited = quota.unlimited === true;
          const isCreditBalance = quota.isCreditBalance === true;
          const colors = isCreditBalance
            ? { text: "text-indigo-300", bg: "bg-indigo-500", bgLight: "bg-indigo-500/10", emoji: "💰" }
            : getColorClasses(quota.colorPercentage ?? quota.remaining);
          // Qoder flags open-ended plans with `neverExpires` (its API reports a
          // year-9999 sentinel). Return "-"/"Never expires" rather than an empty
          // countdown: the render below branches on `countdown !== "-"`, so an
          // empty string would fall through to the "in " label.
          const countdown = quota.neverExpires ? "-" : formatResetTime(quota.resetAt);
          // Providers that expose a detail page but no per-bucket reset date
          // (Qoder add-on grants) get a pointer to it instead of a bare "N/A".
          const seeDetails = !quota.neverExpires && !quota.resetAt && Boolean(quota.detailUrl);
          const resetDisplay = quota.emptyMessage
            ? quota.emptyMessage
            : quota.neverExpires
            ? "Never expires"
            : seeDetails
              ? "See details"
              : formatResetTimeDisplay(quota.resetAt);
          const resetSecondaryText = seeDetails && quota.detailUrl ? quota.detailUrl : resetDisplay;
          // recurring defaults true: a missing flag means the quota
          // refreshes at resetAt. Bonus/one-shot packs set recurring:false
          // and their resetAt is a hard expiry, so word it as "expires".
          const recurring = quota.recurring !== false;
          const countdownLabel = recurring ? `in ${countdown}` : `expires in ${countdown}`;

          // "See details" rows are a link to the provider's own usage page —
          // used where the API exposes no per-bucket date (Qoder add-on grants).
          const renderResetCell = (className) =>
            seeDetails ? (
              <a
                href={quota.detailUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={`${className}  inline-flex items-center gap-0.5 hover:text-text-main hover:underline`}
                title={tf("Open usage details: {reset}", { reset: resetSecondaryText })}
                aria-label={tf("Open usage details for {name}", { name: quota.name })}
              >
                {resetDisplay}
                <span className="material-symbols-outlined text-[12px]">open_in_new</span>
              </a>
            ) : (
              resetDisplay
            );

          return (
            <div
              key={`${quota.name}-${quota.index}`}
              className={`${layout} items-center border-b border-border-subtle hover:bg-bg-alt hover:bg-surface-2 transition-colors ${cellPad}`}
            >
              {/* Name */}
              <div className={`flex min-w-0 items-center gap-1.5 ${codex ? "" : "w-36"}`}>
                <span className={`size-1.5 shrink-0 rounded-full ${colors.bg}`} />
                <span className={`${nameText} font-medium text-text-main ${codex ? "min-w-0 [overflow-wrap:anywhere]" : "truncate"}`}>
                  {displayName}
                </span>
              </div>

              {/* Progress + used/total */}
              <div className={`min-w-0 flex-1 ${compact ? "space-y-1" : "space-y-1.5"}`}>
                {!isUnlimited && !isCreditBalance && (
                <SegmentBar value={quota.remaining} segments={compact ? 24 : 32} className={compact ? "h-1.5" : "h-2.5"} />
                )}

                {codex ? (
                  <div className="text-[11px] tabular-nums text-text-muted [overflow-wrap:anywhere]">
                    {quota.monthly && <div>{quota.used.toLocaleString()} / {quota.total.toLocaleString()}</div>}
                    {tf("{used}% used · {remaining}% left", {
                      used: quota.usedPercent.toLocaleString(), remaining: quota.remaining.toLocaleString(),
                    })}
                    {(quota.reached || quota.remaining === 0) && <div className="text-danger">{tf("Limit reached")}</div>}
                  </div>
                ) : (
                  <div className={`flex items-center justify-between gap-1 min-w-0 ${compact ? "text-[10px]" : "text-[12px]"}`}>
                    <span
                      className="text-text-muted truncate"
                      title={
                        isUnlimited
                          ? tf("{used} used · Unlimited", { used: quota.used.toLocaleString() })
                          : isCreditBalance
                          ? tf("Credit balance: {balance} {currency}", { balance: quota.total.toFixed(2), currency: quota.currency || "" })
                          : `${quota.used.toLocaleString()} / ${quota.total > 0 ? quota.total.toLocaleString() : "∞"}`
                      }
                    >
                      {isUnlimited
                        ? tf("{used} used · Unlimited", { used: quota.used.toLocaleString() })
                        : isCreditBalance
                        ? tf("Credit: {balance} {currency}", { balance: quota.total.toFixed(2), currency: quota.currency || "" })
                        : `${quota.used.toLocaleString()} / ${quota.total > 0 ? quota.total.toLocaleString() : "∞"}${
                            quota.unit ? ` ${quota.unit}` : ""
                          }`}
                    </span>
                    <span className={`font-medium ${isUnlimited ? "text-success" : isCreditBalance ? "text-indigo-300" : colors.text}  shrink-0`}>
                      {isUnlimited ? "Unlimited" : isCreditBalance ? "" : `${quota.remaining}%`}
                    </span>
                  </div>
                )}
              </div>

              {/* Reset time */}
              <div className={codex ? "min-w-0 order-last col-span-full @min-[400px]:order-none @min-[400px]:col-auto" : "min-w-0 shrink"}>
                {codex ? (
                  <div className={resetPrimary}>
                    {quota.resetAt ? tf("Renews {time}", { time: new Date(quota.resetAt).toLocaleString() }) : tf("Renewal unknown")}
                  </div>
                ) : countdown !== "-" || resetDisplay ? (
                  compact ? (
                    <div
                      className={`${resetPrimary}  text-text-main font-medium truncate`}
                      title={resetSecondaryText || ""}
                    >
                      {countdown !== "-" ? countdownLabel : renderResetCell(resetPrimary)}
                    </div>
                  ) : (
                    <div className="min-w-0 space-y-0.5">
                      {countdown !== "-" && (
                        <div className={`${resetPrimary}  text-text-main font-medium truncate`}>
                          {countdownLabel}
                        </div>
                      )}
                      {resetDisplay && (
                        <div className={`${resetSecondary}  text-text-muted truncate`}>
                          {renderResetCell(resetSecondary)}
                        </div>
                      )}
                    </div>
                  )
                ) : (
                  <div className={`${resetPrimary}  text-text-muted italic`}>N/A</div>
                )}
              </div>

              {/* Hide action */}
              {hasHideAction && (
                <button
                  type="button"
                  onClick={() => onHideQuota(quota)}
                  className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-text-muted transition-colors hover:bg-surface-2 hover:text-text-main"
                  title={hideLabel}
                  aria-label={hideLabel}
                >
                  <span className="material-symbols-outlined text-[15px]">
                    visibility_off
                  </span>
                </button>
              )}
            </div>
          );
        })}
      </div>

      {totalPages > 1 && (
        <div className="rounded-[6px] border border-border bg-bg-alt px-2 py-1.5 bg-surface-2">
          <div className="flex items-center justify-between gap-2 text-[10px] text-text-muted">
            <span>
              Showing {pageStart}-{pageEnd} of {sortedQuotas.length}
            </span>
            <span>
              Page {page} / {totalPages}
            </span>
          </div>
          <div className="mt-1.5 flex items-center justify-end gap-1">
            <button
              type="button"
              onClick={() => setPage(page - 1)}
              disabled={page === 1}
              className="flex h-6 items-center rounded-[6px] border border-border px-2 text-[10px] text-text-main transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Prev
            </button>
            <button
              type="button"
              onClick={() => setPage(page + 1)}
              disabled={page === totalPages}
              className="flex h-6 items-center rounded-[6px] border border-border px-2 text-[10px] text-text-main transition-colors hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-40"
            >
              Next
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
