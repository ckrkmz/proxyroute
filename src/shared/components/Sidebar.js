"use client";

import { useState, useEffect } from "react";
import PropTypes from "prop-types";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/shared/utils/cn";
import { APP_CONFIG, UPDATER_CONFIG } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS } from "@/shared/constants/providers";
import { useCopyToClipboard } from "@/shared/hooks/useCopyToClipboard";
import { useDashboardRole } from "@/shared/hooks/useDashboardRole";
import { useTheme } from "@/shared/hooks/useTheme";
import useSettingsStore from "@/store/settingsStore";
import { useUiStore } from "@/store/uiStore";
import { useModKey } from "@/shared/hooks/useModKey";
import { translate, useTf } from "@/i18n/runtime";
import Button from "./Button";
import { viewerPage } from "./viewer/routes";
import { ConfirmModal } from "./Modal";

export const VISIBLE_MEDIA_KINDS = ["embedding", "image", "video", "tts", "stt", "systemone"];
// Combined entry: webSearch + webFetch share one page at /dashboard/media-providers/web
export const COMBINED_WEB_ITEM = {
  id: "web",
  label: "Web Fetch & Search",
  icon: "travel_explore",
  href: "/dashboard/media-providers/web",
};

// Viewer-visible routes (filtered by allowedHrefs). Order = sidebar order.
export const navItems = [
  { href: "/dashboard/endpoint", label: "Endpoint & Key", icon: "api" },
  { href: "/dashboard/providers", label: "Providers", icon: "dns" },
  { href: "/dashboard/combos", label: "Combos", icon: "layers" },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart" },
];

export const overviewItems = [
  { href: "/dashboard", label: "Dashboard", icon: "home", exact: true },
  { href: "/dashboard/endpoint", label: "Endpoint & Key", icon: "api" },
  { href: "/dashboard/providers", label: "Providers", icon: "dns" },
  { href: "/dashboard/combos", label: "Combos", icon: "layers" },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart" },
  { href: "/dashboard/quota", label: "Quota Tracker", icon: "data_usage" },
];

export const manageItems = [
  { href: "/dashboard/token-saver", label: "Token Saver", icon: "savings" },
  { href: "/dashboard/pricing", label: "Pricing", icon: "payments" },
  { href: "/dashboard/cli-tools", label: "CLI Tools", icon: "terminal" },
  { href: "/dashboard/proxy-pools", label: "Proxy Pools", icon: "lan" },
  { href: "/dashboard/skills", label: "Skills", icon: "extension" },
];

export const monitorItems = [
  { href: "/dashboard/console-log", label: "Console Log", icon: "monitor_heart" },
  { href: "/dashboard/translator", label: "Translator", icon: "translate", flag: "translator" },
  { href: "/dashboard/profile", label: "Settings", icon: "settings", keys: ["mod", ","] },
];

// Colored app tiles in the left rail — quick jumps between the main areas.
const railItems = [
  { href: "/dashboard", label: "Dashboard", icon: "space_dashboard", tone: "bg-brand-500 text-white", exact: true },
  { href: "/dashboard/providers", label: "Providers", icon: "dns", tone: "bg-violet-600 text-white" },
  { href: "/dashboard/usage", label: "Usage", icon: "bar_chart", tone: "bg-rose-600 text-white" },
  { href: "/dashboard/cli-tools", label: "CLI Tools", icon: "terminal", tone: "bg-blue-600 text-white" },
];

function isAdminRouteActive(pathname, href, exact) {
  if (exact) return pathname === href;
  return pathname === href || pathname.startsWith(`${href}/`) || pathname.startsWith(`${href}?`);
}

export default function Sidebar({ onClose, allowedHrefs }) {
  useEffect(() => {
    // Older versions stored raw CLI keys in both preset lists.
    try {
      window.localStorage.removeItem("proxyroute.cliToolApiKeyPresets");
      window.localStorage.removeItem("proxyroute.cliToolEndpointPresets");
    } catch { /* Browser storage is disabled. */ }
  }, []);

  if (allowedHrefs) return <SidebarFrame allowedHrefs={allowedHrefs} onClose={onClose} />;
  return <AdminSidebar onClose={onClose} />;
}

function SectionLabel({ children }) {
  return (
    <p className="px-2.5 pt-4 pb-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-text-subtle">
      {children}
    </p>
  );
}

function AttentionBadge({ data }) {
  const tf = useTf();
  if (!data?.total) return null;
  const auth = data.auth > 0;
  const summary = [
    data.auth ? tf("{count} need signing in again", { count: data.auth }) : null,
    data.error ? tf("{count} failing", { count: data.error }) : null,
  ].filter(Boolean).join(" · ");
  return (
    <span
      title={summary}
      aria-label={summary}
      className={cn(
        "relative inline-flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold leading-none tabular-nums ring-1 ring-inset",
        auth ? "bg-danger/15 text-danger ring-danger/35" : "bg-warning/15 text-warning ring-warning/35",
      )}
    >
      {auth && <span className="absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-danger shadow-[0_0_0_2px_var(--color-sidebar,var(--color-bg))]" aria-hidden="true" />}
      {data.total > 9 ? "9+" : data.total}
    </span>
  );
}

AttentionBadge.propTypes = { data: PropTypes.object };

function NavItem({ href, icon, label, active, onClick, trailing, external }) {
  const cls = cn(
    "group flex h-8 items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] transition-colors",
    active ? "nav-active" : "text-text-muted hover:bg-surface-2 hover:text-text-main",
  );
  const inner = (
    <>
      <span
        className={cn(
          "material-symbols-outlined text-[17px]",
          active ? "text-text-main" : "text-text-subtle group-hover:text-text-main",
        )}
      >
        {icon}
      </span>
      <span className="flex-1 truncate">{label}</span>
      {trailing}
    </>
  );
  if (external) {
    return (
      <a href={href} target="_blank" rel="noreferrer" onClick={onClick} className={cls}>
        {inner}
      </a>
    );
  }
  return (
    <Link href={href} onClick={onClick} aria-current={active ? "page" : undefined} className={cls}>
      {inner}
    </Link>
  );
}

function Rail({ onClose, allowedHrefs }) {
  const tf = useTf();
  const pathname = usePathname();
  const { isDark, toggleTheme } = useTheme();
  const mod = useModKey();
  const items = allowedHrefs
    ? railItems.filter((i) => allowedHrefs.includes(i.href))
    : railItems;
  return (
    <div className="flex w-[52px] shrink-0 flex-col items-center border-r border-border bg-rail py-3">
      <Link
        href="/dashboard"
        onClick={onClose}
        data-tip={APP_CONFIG.name}
        aria-label={APP_CONFIG.name}
        className="flex size-8 items-center justify-center rounded-[8px]"
      >
        <img src="/logo-mark.svg" alt="" aria-hidden="true" className="size-7 object-contain" />
      </Link>
      <div className="mt-4 flex flex-col items-center gap-2.5">
        {items.map((item) => {
          const active = isAdminRouteActive(pathname, item.href, item.exact);
          return (
            <Link
              key={item.href}
              href={item.href}
              onClick={onClose}
              data-tip={item.label}
              aria-label={item.label}
              className={cn(
                "flex size-9 items-center justify-center rounded-[10px] p-[3px] transition-all",
                active ? "ring-1 ring-border bg-surface-2" : "hover:bg-surface-2",
              )}
            >
              <span
                className={cn(
                  "flex size-full items-center justify-center rounded-[7px] shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]",
                  item.tone,
                )}
              >
                <span className="material-symbols-outlined text-[16px]">{item.icon}</span>
              </span>
            </Link>
          );
        })}
      </div>
      <div className="mt-auto flex flex-col items-center gap-1">
        <a
          href="https://github.com/ckrkmz/proxyroute"
          target="_blank"
          rel="noreferrer"
          data-tip="Help & Support"
          aria-label="Help & Support"
          className="flex size-8 items-center justify-center rounded-[8px] text-text-subtle hover:bg-surface-2 hover:text-text-main"
        >
          <span className="material-symbols-outlined text-[18px]">support</span>
        </a>
        <button
          type="button"
          onClick={toggleTheme}
          data-tip={tf("{mode} mode  ⇧{mod}L", { mode: translate(isDark ? "Light" : "Dark"), mod })}
          aria-label={tf("Switch to {mode} mode", { mode: translate(isDark ? "Light" : "Dark").toLowerCase() })}
          className="flex size-8 items-center justify-center rounded-[8px] text-text-subtle hover:bg-surface-2 hover:text-text-main"
        >
          <span className="material-symbols-outlined text-[18px]">{isDark ? "light_mode" : "dark_mode"}</span>
        </button>
        {!allowedHrefs && (
          <Link
            href="/dashboard/profile"
            onClick={onClose}
            data-tip={tf("Settings  {mod},", { mod })}
            aria-label="Settings"
            className="flex size-8 items-center justify-center rounded-[8px] text-text-subtle hover:bg-surface-2 hover:text-text-main"
          >
            <span className="material-symbols-outlined text-[18px]">settings</span>
          </Link>
        )}
      </div>
    </div>
  );
}

function UserCard() {
  const status = useDashboardRole();
  const name = status?.displayName || (status?.role === "admin" ? "Administrator" : "Viewer");
  const sub = status?.loginMethod
    ? `${status.role === "admin" ? "Admin" : "Viewer"} · ${status.loginMethod}`
    : status?.role === "admin" ? "Operations" : "Read-only";
  const initial = (name || "?").trim().charAt(0).toUpperCase();
  return (
    <div className="flex items-center gap-2.5 rounded-[10px] border border-border bg-surface/70 p-2">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-[8px] bg-gradient-to-br from-brand-400 to-brand-700 text-[13px] font-semibold text-white">
        {initial}
      </div>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[13px] text-text-main" title={name}>{name}</p>
        <p className="truncate text-[11px] text-text-subtle">{sub}</p>
      </div>
      <span className="material-symbols-outlined text-[16px] text-text-subtle">unfold_more</span>
    </div>
  );
}

function SidebarFrame({ onClose, allowedHrefs, updateNotice, children, footer }) {
  const tf = useTf();
  const pathname = usePathname();
  const collapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  // Mobile drawer (onClose set) is never collapsed; desktop honours the persisted toggle.
  const isCollapsed = !onClose && collapsed;
  const mod = useModKey();
  const items = allowedHrefs ? navItems.filter((item) => allowedHrefs.includes(item.href)) : navItems;
  const isActive = (href) => (pathname === "/dashboard" ? "/dashboard/endpoint" : pathname) === href;
  return (
    <aside className="app-chrome flex h-full min-h-full">
      <Rail onClose={onClose} allowedHrefs={allowedHrefs} />
      <div
        className={cn(
          "overflow-hidden transition-[width] duration-200 ease-[cubic-bezier(0.22,1,0.36,1)]",
          isCollapsed ? "w-0" : "w-[236px]",
        )}
        aria-hidden={isCollapsed || undefined}
        inert={isCollapsed || undefined}
      >
      <div className="sidebar-glow flex h-full w-[236px] flex-col border-r border-border">
        {/* Workspace header */}
        <div className="flex h-[52px] shrink-0 items-center gap-2.5 border-b border-border px-3">
          <Link
            href="/dashboard"
            onClick={onClose}
            className="flex min-w-0 flex-1 items-center gap-2.5"
          >
            <img src="/logo-mark.svg" alt="" aria-hidden="true" className="size-7 shrink-0 object-contain" />
            <span className="truncate text-[16px] font-medium tracking-tight text-text-main" title={allowedHrefs ? undefined : `v${APP_CONFIG.version}`}>
              {APP_CONFIG.name}
            </span>
          </Link>
          {(
            <button
              type="button"
              onClick={onClose || toggleSidebar}
              aria-label={onClose ? "Close sidebar" : "Collapse sidebar"}
              data-tip={onClose ? undefined : tf("Collapse  {mod}B", { mod })}
              data-tip-pos="bottom"
              className="flex size-6 items-center justify-center rounded-[6px] text-text-subtle hover:bg-surface-2 hover:text-text-main"
            >
              <span className="material-symbols-outlined text-[18px]">keyboard_double_arrow_left</span>
            </button>
          )}
        </div>
        {updateNotice && <div className="px-3 pt-3">{updateNotice}</div>}

        {/* Navigation */}
        <nav className="flex-1 overflow-y-auto custom-scrollbar px-2 pb-3">
          {allowedHrefs ? (
            <>
              <SectionLabel>Overview</SectionLabel>
              <div className="space-y-0.5">
                {items.map((item) => (
                  <NavItem
                    key={item.href}
                    href={item.href}
                    icon={item.icon}
                    label={viewerPage(item.href)?.title ?? item.label}
                    active={isActive(item.href)}
                    onClick={onClose}
                  />
                ))}
              </div>
            </>
          ) : (
            children
          )}
        </nav>

        <div className="shrink-0 px-2 pb-3">
          {footer}
          <UserCard />
        </div>
      </div>
      </div>
    </aside>
  );
}

function AdminSidebar({ onClose }) {
  const tf = useTf();
  const pathname = usePathname();
  const mod = useModKey();
  const isActive = (href, exact) => isAdminRouteActive(pathname, href, exact);
  const [mediaOpen, setMediaOpen] = useState(() => pathname.startsWith("/dashboard/media-providers"));
  const [isDisconnected, setIsDisconnected] = useState(false);
  const [updateInfo, setUpdateInfo] = useState(null);
  const [showUpdateModal, setShowUpdateModal] = useState(false);
  const [isUpdating, setIsUpdating] = useState(false);
  const [shutdownCountdown, setShutdownCountdown] = useState(0);
  const [releaseUpdate, setReleaseUpdate] = useState(null);
  const [enableTranslator, setEnableTranslator] = useState(false);
  const attention = useProviderAttention(pathname);
  const { copied, copy } = useCopyToClipboard(2000);

  const INSTALL_CMD = UPDATER_CONFIG.installCmdLatest;

  useEffect(() => {
    useSettingsStore
      .getState()
      .fetchSettings()
      .then((data) => {
        if (data?.enableTranslator) setEnableTranslator(true);
      });
  }, []);

  // The dashboard layout stays mounted across navigation and new releases.
  useEffect(() => {
    let pending;
    const check = async () => {
      if (document.hidden || pending) return;
      const controller = new AbortController();
      pending = controller;
      const timeout = setTimeout(() => controller.abort(), 10_000);
      try {
        const res = await fetch("/api/version", {
          cache: "no-store",
          signal: controller.signal,
        });
        if (!res.ok) return;
        const data = await res.json();
        if (controller.signal.aborted) return;
        if (data.hasUpdate || data.managedUpdate) setUpdateInfo(data);
        else if (data.latestVersion) setUpdateInfo(null);
      } catch {
        // Keep the existing notice during a restart or network interruption.
      } finally {
        clearTimeout(timeout);
        pending = null;
      }
    };
    check();
    const timer = setInterval(check, 60_000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      pending?.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, []);

  const isReleaseMode = updateInfo?.updateMode === "release";

  const startReleaseUpdate = () => runReleaseUpdate(updateInfo?.latestVersion, setReleaseUpdate);

  // Open manual update panel (no countdown yet — user must click Copy to trigger shutdown)
  const handleUpdate = () => {
    setShowUpdateModal(false);
    if (isReleaseMode) {
      startReleaseUpdate();
      return;
    }
    setIsUpdating(true);
  };

  // Triggered by Copy button inside ManualUpdatePanel: copy + countdown + shutdown
  const handleCopyAndShutdown = async () => {
    try {
      await navigator.clipboard.writeText(INSTALL_CMD);
    } catch {
      /* clipboard blocked */
    }
    copy(INSTALL_CMD);
    let remaining = UPDATER_CONFIG.shutdownCountdownSec;
    setShutdownCountdown(remaining);
    const timer = setInterval(() => {
      remaining -= 1;
      setShutdownCountdown(remaining);
      if (remaining <= 0) {
        clearInterval(timer);
        fetch("/api/version/shutdown", { method: "POST" }).catch(() => {});
        setIsDisconnected(true);
      }
    }, 1000);
  };

  const handleCancelUpdate = () => {
    setIsUpdating(false);
    setShutdownCountdown(0);
  };

  const mediaActive = pathname.startsWith("/dashboard/media-providers");
  const mediaLinks = [
    ...MEDIA_PROVIDER_KINDS.filter((k) => VISIBLE_MEDIA_KINDS.includes(k.id)).map((kind) => ({
      id: kind.id,
      label: kind.label,
      icon: kind.icon,
      href: `/dashboard/media-providers/${kind.id}`,
    })),
    COMBINED_WEB_ITEM,
  ];

  return (
    <>
      <SidebarFrame
        onClose={onClose}
        updateNotice={
          updateInfo?.managedUpdate ? (
            <p className="rounded-[8px] border border-border bg-surface/60 px-2.5 py-2 text-[11px] text-pretty text-text-muted">
              Managed installation. Run <code className="font-mono">update</code> inside the container during a
              maintenance window.
            </p>
          ) : updateInfo?.hasUpdate && updateInfo.updateMode?.startsWith("release") ? (
            <div className="banner-amber flex flex-col gap-1.5 rounded-[8px] px-2.5 py-2">
              <span className="text-[11px] font-medium text-brand-300">
                New version available · v{updateInfo.latestVersion}
              </span>
              {isReleaseMode ? (
                <button
                  onClick={() => setShowUpdateModal(true)}
                  className="h-6 self-start rounded-[6px] bg-brand-500 px-2 text-[11px] font-medium text-white hover:bg-brand-400"
                >
                  Update now
                </button>
              ) : (
                <a className="text-[11px] text-brand-300 underline" target="_blank" rel="noopener noreferrer"
                  href="https://github.com/ckrkmz/proxyroute/blob/main/docs/INSTALL.md#updating-an-existing-installation">
                  Update instructions
                </a>
              )}
            </div>
          ) : updateInfo?.hasUpdate ? (
            <div className="banner-amber flex flex-col gap-1.5 rounded-[8px] px-2.5 py-2">
              <span className="text-[11px] font-medium text-brand-300">
                New version available · v{updateInfo.latestVersion}
              </span>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setShowUpdateModal(true)}
                  className="h-6 shrink-0 rounded-[6px] bg-brand-500 px-2 text-[11px] font-medium text-white hover:bg-brand-400"
                >
                  Update now
                </button>
                <button
                  onClick={() => copy(INSTALL_CMD)}
                  title="Copy install command"
                  className="min-w-0 flex-1 text-left hover:opacity-80"
                >
                  <code className="block truncate font-mono text-[10px] text-brand-300/80">
                    {copied ? "✓ copied!" : INSTALL_CMD}
                  </code>
                </button>
              </div>
            </div>
          ) : null
        }
        footer={
          <>
            <div className="flex items-baseline justify-between gap-2 pr-2.5">
              <SectionLabel>Monitor</SectionLabel>
              <span className="truncate font-mono text-[10px] text-text-subtle" title={`v${APP_CONFIG.version}`}>
                v{APP_CONFIG.version}
              </span>
            </div>
            <div className="mb-3 space-y-0.5">
              {monitorItems
                .filter((item) => item.flag !== "translator" || enableTranslator)
                .map((item) => (
                  <NavItem
                    key={item.href}
                    href={item.href}
                    icon={item.icon}
                    label={item.label}
                    active={isActive(item.href)}
                    onClick={onClose}
                    trailing={
                      item.keys ? (
                        <span className="flex gap-0.5">
                          {item.keys.map((k) => (
                            <span key={k} className="kbd">{k === "mod" ? mod : k}</span>
                          ))}
                        </span>
                      ) : null
                    }
                  />
                ))}
            </div>
          </>
        }
      >
        <SectionLabel>Overview</SectionLabel>
        <div className="space-y-0.5">
          {overviewItems.map((item) => (
            <NavItem
              key={item.href}
              href={item.href}
              icon={item.icon}
              label={item.label}
              active={isActive(item.href, item.exact)}
              onClick={onClose}
              trailing={item.href === "/dashboard/providers" ? <AttentionBadge data={attention} /> : null}
            />
          ))}
        </div>

        <SectionLabel>Manage</SectionLabel>
        <div className="space-y-0.5">
          {manageItems.map((item) => (
            <NavItem
              key={item.href}
              href={item.href}
              icon={item.icon}
              label={item.label}
              active={isActive(item.href)}
              onClick={onClose}
            />
          ))}

          {/* Media Providers accordion */}
          <button
            type="button"
            onClick={() => setMediaOpen((v) => !v)}
            aria-expanded={mediaOpen}
            className={cn(
              "group flex h-8 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-[13px] transition-colors",
              mediaActive && !mediaOpen ? "nav-active" : "text-text-muted hover:bg-surface-2 hover:text-text-main",
            )}
          >
            <span className="material-symbols-outlined text-[17px] text-text-subtle group-hover:text-text-main">perm_media</span>
            <span className="flex-1 text-left">Media Providers</span>
            <span
              className="material-symbols-outlined text-[16px] text-text-subtle transition-transform"
              style={{ transform: mediaOpen ? "rotate(180deg)" : "rotate(0deg)" }}
            >
              expand_more
            </span>
          </button>
          {mediaOpen && (
            <div className="ml-[19px] space-y-0.5 border-l border-dashed border-border pl-2">
              {mediaLinks.map((item) => (
                <NavItem
                  key={item.id}
                  href={item.href}
                  icon={item.icon}
                  label={item.label}
                  active={pathname.startsWith(item.href)}
                  onClick={onClose}
                />
              ))}
            </div>
          )}

        </div>
      </SidebarFrame>

      {/* Update Confirmation Modal */}
      <ConfirmModal
        isOpen={showUpdateModal}
        onClose={() => setShowUpdateModal(false)}
        onConfirm={handleUpdate}
        title="Update ProxyRoute"
        message={
          isReleaseMode
            ? tf("Install v{version} from the GitHub release? The service restarts and the dashboard is unavailable for about a minute.", { version: updateInfo?.latestVersion || "" })
            : tf("Show install command for v{version}? You can copy it and shutdown to install manually.", { version: updateInfo?.latestVersion || "" })
        }
        confirmText={isReleaseMode ? "Update" : "Show Command"}
        cancelText="Cancel"
        variant="primary"
      />

      {releaseUpdate && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-6">
          <ReleaseUpdatePanel {...releaseUpdate} onClose={() => setReleaseUpdate(null)} />
        </div>
      )}

      {/* Disconnected / Updating Overlay */}
      {(isDisconnected || isUpdating) && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-6">
          {isUpdating ? (
            <ManualUpdatePanel
              latestVersion={updateInfo?.latestVersion}
              installCmd={INSTALL_CMD}
              copied={copied}
              onCopyAndShutdown={handleCopyAndShutdown}
              onCancel={handleCancelUpdate}
              countdown={shutdownCountdown}
              isDisconnected={isDisconnected}
            />
          ) : (
            <div className="text-center p-8">
              <div className="flex items-center justify-center size-16 rounded-full bg-red-500/20 text-red-500 mx-auto mb-4">
                <span className="material-symbols-outlined text-[32px]">power_off</span>
              </div>
              <h2 className="text-xl font-semibold text-white mb-2">Server Disconnected</h2>
              <p className="text-text-muted mb-6">The proxy server has been stopped.</p>
              <Button variant="secondary" onClick={() => globalThis.location.reload()}>
                Reload Page
              </Button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

Sidebar.propTypes = {
  allowedHrefs: PropTypes.arrayOf(PropTypes.string),
  onClose: PropTypes.func,
};

function ReleaseUpdatePanel({ phase, target, message, onClose }) {
  const failed = phase === "failed";
  const done = phase === "done";
  return (
    <div className="w-full max-w-md rounded-[12px] border border-border bg-surface p-6 text-text-main shadow-[var(--shadow-elev)]">
      <div className="mb-4 flex items-center gap-3">
        <div
          className={cn(
            "flex size-11 items-center justify-center rounded-full",
            failed ? "bg-red-500/20 text-red-400" : "bg-brand-500/20 text-brand-300"
          )}
        >
          <span className={cn("material-symbols-outlined text-[24px]", !failed && !done && "animate-spin")}>
            {failed ? "error" : done ? "check_circle" : "progress_activity"}
          </span>
        </div>
        <div className="min-w-0">
          <h2 className="text-lg font-semibold">Update ProxyRoute{target ? ` to v${target}` : ""}</h2>
          <p className="text-xs text-pretty text-text-muted" role="status">{message}</p>
        </div>
      </div>
      {failed ? (
        <Button variant="secondary" fullWidth onClick={onClose}>
          Close
        </Button>
      ) : (
        <p className="text-[11px] text-text-subtle">Keep this tab open; it reloads when the new version is running.</p>
      )}
    </div>
  );
}

ReleaseUpdatePanel.propTypes = {
  phase: PropTypes.string.isRequired,
  target: PropTypes.string,
  message: PropTypes.string,
  onClose: PropTypes.func.isRequired,
};

function ManualUpdatePanel({
  latestVersion,
  installCmd,
  copied,
  onCopyAndShutdown,
  onCancel,
  countdown,
  isDisconnected,
}) {
  const tf = useTf();
  const isCountingDown = countdown > 0;
  return (
    <div className="w-full max-w-lg rounded-[12px] bg-surface border border-border p-6 text-text-main shadow-[var(--shadow-elev)]">
      <div className="flex items-center gap-3 mb-4">
        <div className="flex items-center justify-center size-11 rounded-full bg-amber-500/20 text-amber-400">
          <span className="material-symbols-outlined text-[24px]">content_copy</span>
        </div>
        <div>
          <h2 className="text-lg font-semibold">
            Update ProxyRoute{latestVersion ? ` to v${latestVersion}` : ""}
          </h2>
          <p className="text-xs text-white/60">
            {isDisconnected
              ? "Server stopped. Paste the command into a terminal to install."
              : isCountingDown
                ? tf("Command copied. Server will stop in {seconds}s...", { seconds: countdown })
                : "Click the button below to copy the install command and shutdown."}
          </p>
        </div>
      </div>

      <p className="text-sm text-white/80 mb-2">Install command:</p>
      <div className="w-full px-3 py-2 rounded bg-white/5 mb-4">
        <code className="text-xs font-mono text-amber-400 break-all">{installCmd}</code>
      </div>

      <ol className="text-xs text-white/70 space-y-1 list-decimal list-inside mb-4">
        <li>
          Click <strong>Copy & Shutdown</strong> below.
        </li>
        <li>Paste the command into your terminal and press Enter.</li>
        <li>
          Run <code className="px-1 rounded bg-white/10 text-green-400">proxyroute</code> again after
          install.
        </li>
      </ol>

      {isDisconnected ? (
        <Button variant="secondary" fullWidth onClick={() => globalThis.location.reload()}>
          Reload Page
        </Button>
      ) : (
        <div className="flex gap-2">
          <Button variant="secondary" onClick={onCancel} disabled={isCountingDown}>
            Cancel
          </Button>
          <Button variant="primary" fullWidth onClick={onCopyAndShutdown} disabled={isCountingDown}>
            {copied
              ? "✓ Copied — shutting down..."
              : isCountingDown
                ? tf("Shutting down in {seconds}s", { seconds: countdown })
                : "Copy & Shutdown"}
          </Button>
        </div>
      )}
    </div>
  );
}

ManualUpdatePanel.propTypes = {
  latestVersion: PropTypes.string,
  installCmd: PropTypes.string.isRequired,
  copied: PropTypes.bool,
  onCopyAndShutdown: PropTypes.func.isRequired,
  onCancel: PropTypes.func.isRequired,
  countdown: PropTypes.number,
  isDisconnected: PropTypes.bool,
};

// Admin-only helpers below: the viewer frame above never mounts them.
// Polls the admin-only attention summary: connections whose credentials were lost
// or rejected ("auth") and connections whose last test failed ("error").
function useProviderAttention(pathname) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let alive = true;
    const load = () => {
      if (document.hidden) return;
      fetch("/api/providers/attention", { cache: "no-store" })
        .then((res) => (res.ok ? res.json() : null))
        .then((next) => { if (alive && next) setData(next); })
        .catch(() => {});
    };
    load();
    const timer = setInterval(load, 60_000);
    const onVisible = () => { if (!document.hidden) load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [pathname]);
  return data;
}

// Queue the host updater, then follow it until the new version answers.
async function runReleaseUpdate(target, setState) {
  setState({ phase: "queued", target, message: "Update queued…" });
  try {
    const res = await fetch("/api/version/update", { method: "POST" });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      setState({ phase: "failed", target, message: body.message || "Could not start the update." });
      return;
    }
  } catch {
    setState({ phase: "failed", target, message: "Could not reach the server." });
    return;
  }
  const startedAt = Date.now();
  const poll = () => {
    if (Date.now() - startedAt > UPDATER_CONFIG.releaseUpdateTimeoutMs) {
      setState({ phase: "failed", target, message: "Timed out. Check the host with: journalctl -u proxyroute-update" });
      return;
    }
    const next = () => setTimeout(poll, UPDATER_CONFIG.releaseUpdatePollMs);
    fetch("/api/version/update/status", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
      .then(({ currentVersion, status }) => {
        const recent = status?.at && Date.parse(status.at) >= startedAt - 5000;
        if (currentVersion === target || (recent && status.state === "done" && status.version === currentVersion)) {
          setState({ phase: "done", target: currentVersion, message: `Updated to v${currentVersion}. Reloading…` });
          setTimeout(() => globalThis.location.reload(), 1500);
          return;
        }
        if (recent && (status.state === "failed" || status.state === "rolled_back" || status.state === "up_to_date")) {
          setState({ phase: "failed", target, message: status.message });
          return;
        }
        setState({ phase: "running", target, message: (recent && status.message) || "Waiting for the updater…" });
        next();
      })
      .catch(() => {
        setState({ phase: "running", target, message: "Service is restarting…" });
        next();
      });
  };
  poll();
}
