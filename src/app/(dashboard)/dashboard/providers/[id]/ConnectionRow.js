"use client";

import { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useTf } from "@/i18n/runtime";
import { getStatusVariant as getConnectionStatusVariant } from "@/shared/utils/connectionStatus";
import PropTypes from "prop-types";
import { useDashboardRole } from "@/shared/hooks/useDashboardRole";
import { Badge, Toggle, Tooltip } from "@/shared/components";
import CooldownTimer from "./CooldownTimer";
import { describeConnectionError } from "./connectionErrorText";

const healthLabels = { healthy: "Healthy", degraded: "Degraded", rate_limited: "Rate limited",
  needs_reauth: "Reauthorization required", unavailable: "Unavailable", disabled: "Disabled", unknown: "Unknown" };

export default function ConnectionRow({ health, connection, proxyPools, isOAuth, isFirst, isLast, onMoveUp, onMoveDown, onToggleActive, onUpdateProxy, onEdit, onDelete, oneByOneStatus = null, autoPing = null, selected = false, onToggleSelect = null, weightSlot = null }) {
  const tf = useTf();
  const role = useDashboardRole()?.role;
  const [showProxyDropdown, setShowProxyDropdown] = useState(false);
  const [updatingProxy, setUpdatingProxy] = useState(false);
  const proxyDropdownRef = useRef(null);
  const proxyBtnRef = useRef(null);
  const [proxyDropdownStyle, setProxyDropdownStyle] = useState(null);

  const proxyPoolMap = new Map((proxyPools || []).map((pool) => [pool.id, pool]));
  const boundProxyPoolId = connection.providerSpecificData?.proxyPoolId || null;
  const boundProxyPool = boundProxyPoolId ? proxyPoolMap.get(boundProxyPoolId) : null;
  const hasLegacyProxy = connection.providerSpecificData?.connectionProxyEnabled === true && !!connection.providerSpecificData?.connectionProxyUrl;
  const hasAnyProxy = !!boundProxyPoolId || hasLegacyProxy;
  const proxyDisplayText = boundProxyPool
    ? `Pool: ${boundProxyPool.name}`
    : boundProxyPoolId
      ? `Pool: ${boundProxyPoolId} (inactive/missing)`
      : hasLegacyProxy
        ? `Legacy: ${connection.providerSpecificData?.connectionProxyUrl}`
        : "";
  const autoPingTooltip = (() => {
    if (!autoPing) return "";
    const activeModes = [];
    if (autoPing.reactiveOn) activeModes.push(tf("On reset"));
    if (autoPing.scheduleOn) activeModes.push(tf("Scheduled ({summary})", { summary: autoPing.scheduleSummary || tf("active") }));
    if (activeModes.length > 0) {
      return tf("Auto-ping active: {modes}. Click to configure.", { modes: activeModes.join(" + ") });
    }
    return autoPing.provider === "codex"
      ? tf("Auto-starts the next 5h Codex window after reset or on schedule. Click to configure.")
      : tf("Auto-starts a new window on quota reset or fixed schedule. Click to configure.");
  })();

  let maskedProxyUrl = "";
  if (boundProxyPool?.proxyUrl || connection.providerSpecificData?.connectionProxyUrl) {
    const rawProxyUrl = boundProxyPool?.proxyUrl || connection.providerSpecificData?.connectionProxyUrl;
    try {
      const parsed = new URL(rawProxyUrl);
      maskedProxyUrl = `${parsed.protocol}//${parsed.hostname}${parsed.port ? `:${parsed.port}` : ""}`;
    } catch {
      maskedProxyUrl = rawProxyUrl;
    }
  }

  const noProxyText = boundProxyPool?.noProxy || connection.providerSpecificData?.connectionNoProxy || "";

  let proxyBadgeVariant = "default";
  if (boundProxyPool?.isActive === true) {
    proxyBadgeVariant = "success";
  } else if (boundProxyPoolId || hasLegacyProxy) {
    proxyBadgeVariant = "error";
  }

  // Render via portal + fixed positioning so ancestor overflow (scrollable
  // connections list) can't clip the dropdown
  const toggleProxyDropdown = () => {
    if (showProxyDropdown) {
      setShowProxyDropdown(false);
      return;
    }
    const rect = proxyBtnRef.current?.getBoundingClientRect();
    if (!rect) {
      setShowProxyDropdown(true);
      return;
    }
    const estimatedHeight = ((proxyPools?.length || 0) + 1) * 34 + 8;
    const spaceBelow = window.innerHeight - rect.bottom;
    const flipUp = spaceBelow < estimatedHeight && rect.top > spaceBelow;
    setProxyDropdownStyle({
      position: "fixed",
      right: window.innerWidth - rect.right,
      ...(flipUp
        ? { bottom: window.innerHeight - rect.top + 4, maxHeight: Math.max(rect.top - 8, 120) }
        : { top: rect.bottom + 4, maxHeight: Math.max(spaceBelow - 8, 120) }),
    });
    setShowProxyDropdown(true);
  };

  // Close dropdown when clicking outside, scrolling, or resizing
  useEffect(() => {
    if (!showProxyDropdown) return;
    const handleClick = (e) => {
      if (
        proxyDropdownRef.current?.contains(e.target) ||
        proxyBtnRef.current?.contains(e.target)
      ) return;
      setShowProxyDropdown(false);
    };
    const close = () => setShowProxyDropdown(false);
    document.addEventListener("mousedown", handleClick);
    window.addEventListener("resize", close);
    document.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      window.removeEventListener("resize", close);
      document.removeEventListener("scroll", close, true);
    };
  }, [showProxyDropdown]);

  const handleSelectProxy = async (poolId) => {
    setUpdatingProxy(true);
    try {
      await onUpdateProxy(poolId === "__none__" ? null : poolId);
    } finally {
      setUpdatingProxy(false);
      setShowProxyDropdown(false);
    }
  };

  const rowAuthType = connection.authType || (isOAuth ? "oauth" : "apikey");
  const isOAuthConnection = rowAuthType === "oauth";
  const isCookieConnection = rowAuthType === "cookie";
  const isLeaseConnection = rowAuthType === "mcode-lease";
  const authIcon = isLeaseConnection ? "desktop_windows" : isCookieConnection ? "cookie" : isOAuthConnection ? "lock" : "key";
  const authLabel = isLeaseConnection ? "Desktop Lease" : isOAuthConnection ? "OAuth" : isCookieConnection ? "Cookie" : "API Key";
  const displayName = connection.name?.trim()
    || connection.email?.trim()
    || connection.displayName?.trim()
    || (isLeaseConnection ? "Desktop Lease" : isOAuthConnection ? "OAuth Account" : isCookieConnection ? "Cookie Account" : "API Key");
  const secondaryDisplayName = connection.name?.trim() && connection.email?.trim() && connection.name.trim() !== connection.email.trim()
    ? connection.email.trim()
    : connection.name?.trim() && connection.displayName?.trim() && connection.name.trim() !== connection.displayName.trim()
      ? connection.displayName.trim()
      : null;

  // Use useState + useEffect for impure Date.now() to avoid calling during render
  const [isCooldown, setIsCooldown] = useState(false);

  // Get earliest model lock timestamp (useEffect handles the Date.now() comparison)
  const modelLockUntil = Object.entries(connection)
    .filter(([k]) => k.startsWith("modelLock_"))
    .map(([, v]) => v)
    .filter(v => !!v)
    .sort()[0] || null;

  useEffect(() => {
    const checkCooldown = () => {
      const until = Object.entries(connection)
        .filter(([k]) => k.startsWith("modelLock_"))
        .map(([, v]) => v)
        .filter(v => v && new Date(v).getTime() > Date.now())
        .sort()[0] || null;
      setIsCooldown(!!until);
    };

    checkCooldown();
    const interval = modelLockUntil ? setInterval(checkCooldown, 1000) : null;
    return () => {
      if (interval) clearInterval(interval);
    };
  }, [modelLockUntil]);

  // Determine effective status (override unavailable if cooldown expired)
  const effectiveStatus = (connection.testStatus === "unavailable" && !isCooldown)
    ? "active"  // Cooldown expired u2192 treat as active
    : connection.testStatus;

  const getStatusVariant = () => getConnectionStatusVariant(connection.isActive, effectiveStatus);

  const getOneByOneVariant = () => {
    if (!oneByOneStatus) return "default";
    if (oneByOneStatus.state === "success") return "success";
    if (oneByOneStatus.state === "failed") return "error";
    if (oneByOneStatus.state === "testing") return "primary";
    return "default";
  };

  const getOneByOneLabel = () => {
    if (!oneByOneStatus) return null;
    if (oneByOneStatus.state === "queued") return "queued";
    if (oneByOneStatus.state === "testing") return "testing";
    if (oneByOneStatus.state === "success") return "success";
    if (oneByOneStatus.state === "failed") return oneByOneStatus.error ? `failed: ${oneByOneStatus.error}` : "failed";
    return null;
  };

  const isEnabled = connection.isActive !== false;
  // One status chip: health when known (it is the richer signal), else the test status.
  const healthTone = {
    healthy: "bg-emerald-500/12 text-emerald-300 border-emerald-500/20",
    degraded: "bg-amber-500/12 text-amber-300 border-amber-500/20",
    rate_limited: "bg-amber-500/12 text-amber-300 border-amber-500/20",
    needs_reauth: "bg-rose-500/12 text-rose-300 border-rose-500/25",
    unavailable: "bg-rose-500/12 text-rose-300 border-rose-500/25",
  };
  const statusChip = !isEnabled
    ? { label: "Disabled", tone: "bg-surface-2 text-text-muted border-border", dot: "bg-text-subtle" }
    : health
      ? { label: healthLabels[health.state] || healthLabels.unknown, tone: healthTone[health.state] || "bg-surface-2 text-text-muted border-border", dot: health.state === "healthy" ? "bg-emerald-400" : health.state === "degraded" || health.state === "rate_limited" ? "bg-amber-400" : health.state === "unknown" ? "bg-text-subtle" : "bg-rose-500" }
      : { label: effectiveStatus || "Unknown", tone: getStatusVariant() === "success" ? healthTone.healthy : getStatusVariant() === "error" ? healthTone.unavailable : "bg-surface-2 text-text-muted border-border", dot: getStatusVariant() === "success" ? "bg-emerald-400" : getStatusVariant() === "error" ? "bg-rose-500" : "bg-text-subtle" };
  const chip = "inline-flex h-5 items-center gap-1 rounded-[5px] border px-1.5 text-[11px] font-medium";
  const iconBtn = "flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface text-text-muted transition-colors hover:bg-surface-2 hover:text-text-main";

  return (
    <div className={`group flex min-w-0 flex-col gap-2 px-2 py-2.5 transition-colors hover:bg-surface-2/40 sm:flex-row sm:items-center sm:gap-3 ${isEnabled ? "" : "opacity-60"}`}>
      <div className="flex min-w-0 flex-1 items-center gap-2.5">
        {onToggleSelect && (
          <input
            type="checkbox"
            checked={!!selected}
            onChange={onToggleSelect}
            aria-label={tf("Select {name}", { name: displayName })}
            className="shrink-0"
          />
        )}
        {/* Priority: number with the move controls stacked beside it */}
        <div className="flex shrink-0 items-center rounded-[7px] border border-border bg-bg-alt">
          <span className="w-7 text-center font-mono text-[11px] text-text-muted" title="Priority">{connection.priority}</span>
          <div className="flex flex-col border-l border-border">
            <button
              type="button"
              onClick={onMoveUp}
              disabled={isFirst}
              aria-label="Move up"
              className="flex h-3.5 w-5 items-center justify-center text-text-subtle hover:text-text-main disabled:opacity-25"
            >
              <span className="material-symbols-outlined text-[14px]">keyboard_arrow_up</span>
            </button>
            <button
              type="button"
              onClick={onMoveDown}
              disabled={isLast}
              aria-label="Move down"
              className="flex h-3.5 w-5 items-center justify-center border-t border-border text-text-subtle hover:text-text-main disabled:opacity-25"
            >
              <span className="material-symbols-outlined text-[14px]">keyboard_arrow_down</span>
            </button>
          </div>
        </div>
        <span className="flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-border bg-surface-2 text-text-muted" title={authLabel}>
          <span className="material-symbols-outlined text-[16px]">{authIcon}</span>
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-baseline gap-2">
            <p className="truncate text-[13px] font-medium text-text-main" title={displayName}>{displayName}</p>
            {secondaryDisplayName && (
              <p className="hidden truncate text-[12px] text-text-subtle md:block" title={secondaryDisplayName}>{secondaryDisplayName}</p>
            )}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-1.5">
            {health ? (
              <Tooltip text={<span><span>Last error category</span>: {health.lastErrorCategory ?? <span>Unknown</span>} · <span>Rate limit reset</span>: {health.rateLimitResetAt ?? <span>Unknown</span>}</span>}>
                <span className={`${chip} ${statusChip.tone}`}>
                  <i className={`size-1.5 rounded-full ${statusChip.dot}`} />
                  {statusChip.label}
                </span>
              </Tooltip>
            ) : (
              <span className={`${chip} ${statusChip.tone}`}>
                <i className={`size-1.5 rounded-full ${statusChip.dot}`} />
                {statusChip.label}
              </span>
            )}
            <span className={`${chip} border-border bg-surface-2 text-text-muted`}>{authLabel}</span>
            {connection.daybreakBlue === true && <Badge size="sm" variant="info">Daybreak Blue</Badge>}
            {role === "admin" && Number.isInteger(connection.pinnedKeyCount) && connection.pinnedKeyCount > 0 && (
              connection.pinnedKeys?.length ? (
                <Tooltip text={(
                  <ul data-i18n-skip>
                    {connection.pinnedKeys.map(key => <li key={key.id}>{key.name}</li>)}
                  </ul>
                )}>
                  <span className={`${chip} border-border bg-surface-2 text-text-muted`}>
                    <span className="material-symbols-outlined text-[12px]">key</span>
                    {connection.pinnedKeyCount}
                  </span>
                </Tooltip>
              ) : (
                <span className={`${chip} border-border bg-surface-2 text-text-muted`} title="Linked keys">
                  <span className="material-symbols-outlined text-[12px]">key</span>
                  {connection.pinnedKeyCount}
                </span>
              )
            )}
            {hasAnyProxy && (
              <span
                className={`${chip} ${proxyBadgeVariant === "success" ? healthTone.healthy : proxyBadgeVariant === "error" ? healthTone.unavailable : "border-border bg-surface-2 text-text-muted"}`}
                title={[proxyDisplayText, maskedProxyUrl, noProxyText && `no_proxy: ${noProxyText}`].filter(Boolean).join(" · ")}
              >
                <span className="material-symbols-outlined text-[12px]">lan</span>
                Proxy
              </span>
            )}
            {isCooldown && isEnabled && <CooldownTimer until={modelLockUntil} />}
            {connection.globalPriority && (
              <span className="text-[11px] text-text-subtle">Auto: {connection.globalPriority}</span>
            )}
            {getOneByOneLabel() && (
              <Badge variant={getOneByOneVariant()} size="sm">
                {getOneByOneLabel()}
              </Badge>
            )}
            {connection.lastError && isEnabled && (
              <span className="min-w-0 max-w-full truncate text-[11.5px] text-rose-400 sm:max-w-[320px]" title={connection.lastError} data-i18n-skip>
                {describeConnectionError(connection.lastError, tf)}
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="flex shrink-0 items-center justify-end gap-1.5 pl-9 sm:pl-0">
        {weightSlot}
        {(proxyPools || []).length > 0 && (
          <div>
            <button
              ref={proxyBtnRef}
              type="button"
              onClick={toggleProxyDropdown}
              data-tip="Proxy"
              data-tip-pos="bottom"
              aria-label="Proxy"
              className={`${iconBtn} ${hasAnyProxy ? "text-brand-300" : ""}`}
              disabled={updatingProxy}
            >
              <span className={`material-symbols-outlined text-[15px] ${updatingProxy ? "animate-spin" : ""}`}>
                {updatingProxy ? "progress_activity" : "lan"}
              </span>
            </button>
            {showProxyDropdown && createPortal(
              <div
                ref={proxyDropdownRef}
                style={proxyDropdownStyle}
                className="pop-in z-[95] max-w-[78vw] min-w-[180px] overflow-y-auto rounded-[10px] border border-border bg-surface p-1 shadow-[var(--shadow-elev)]"
              >
                <button
                  type="button"
                  onClick={() => handleSelectProxy("__none__")}
                  className={`flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] hover:bg-surface-2 ${!boundProxyPoolId ? "text-brand-300" : "text-text-main"}`}
                >
                  None
                </button>
                {(proxyPools || []).map((pool) => (
                  <button
                    type="button"
                    key={pool.id}
                    onClick={() => handleSelectProxy(pool.id)}
                    className={`flex w-full items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] hover:bg-surface-2 ${boundProxyPoolId === pool.id ? "text-brand-300" : "text-text-main"}`}
                  >
                    {pool.name}
                  </button>
                ))}
              </div>,
              document.body
            )}
          </div>
        )}
        {autoPing && (
          <Tooltip text={autoPingTooltip}>
            <button
              type="button"
              onClick={autoPing.onConfigure}
              aria-label="Auto-ping"
              className={`${iconBtn} ${autoPing.isActive ? "border-brand-500/40 bg-brand-500/10 text-brand-300" : ""}`}
            >
              <span className="material-symbols-outlined text-[15px]">bolt</span>
            </button>
          </Tooltip>
        )}
        <button type="button" onClick={onEdit} data-tip="Edit" data-tip-pos="bottom" aria-label="Edit" className={iconBtn}>
          <span className="material-symbols-outlined text-[15px]">edit</span>
        </button>
        <button
          type="button"
          onClick={onDelete}
          data-tip="Delete"
          data-tip-pos="bottom"
          aria-label="Delete"
          className={`${iconBtn} hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-400`}
        >
          <span className="material-symbols-outlined text-[15px]">delete</span>
        </button>
        <span className="mx-0.5 h-5 w-px bg-border" aria-hidden="true" />
        <Toggle
          size="sm"
          checked={connection.isActive ?? true}
          onChange={onToggleActive}
          aria-label={(connection.isActive ?? true) ? "Disable connection" : "Enable connection"}
        />
      </div>
    </div>
  );
}

ConnectionRow.propTypes = {
  health: PropTypes.object,
  connection: PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    email: PropTypes.string,
    displayName: PropTypes.string,
    pinnedKeyCount: PropTypes.number,
    pinnedKeys: PropTypes.arrayOf(PropTypes.shape({
      id: PropTypes.string.isRequired,
      name: PropTypes.string.isRequired,
    })),
    modelLockUntil: PropTypes.string,
    testStatus: PropTypes.string,
    isActive: PropTypes.bool,
    lastError: PropTypes.string,
    priority: PropTypes.number,
    globalPriority: PropTypes.number,
  }).isRequired,
  proxyPools: PropTypes.arrayOf(PropTypes.shape({
    id: PropTypes.string,
    name: PropTypes.string,
    proxyUrl: PropTypes.string,
    noProxy: PropTypes.string,
    isActive: PropTypes.bool,
  })),
  isOAuth: PropTypes.bool.isRequired,
  isFirst: PropTypes.bool.isRequired,
  isLast: PropTypes.bool.isRequired,
  onMoveUp: PropTypes.func.isRequired,
  onMoveDown: PropTypes.func.isRequired,
  onToggleActive: PropTypes.func.isRequired,
  onUpdateProxy: PropTypes.func,
  onEdit: PropTypes.func.isRequired,
  onDelete: PropTypes.func.isRequired,
  oneByOneStatus: PropTypes.shape({
    state: PropTypes.string,
    error: PropTypes.string,
  }),
  selected: PropTypes.bool,
  onToggleSelect: PropTypes.func,
  weightSlot: PropTypes.node,
  autoPing: PropTypes.shape({
    isActive: PropTypes.bool,
    provider: PropTypes.string,
    reactiveOn: PropTypes.bool,
    scheduleOn: PropTypes.bool,
    scheduleSummary: PropTypes.string,
    onConfigure: PropTypes.func,
  }),
};
