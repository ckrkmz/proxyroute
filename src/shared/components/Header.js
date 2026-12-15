"use client";

import { useEffect, useMemo, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import Link from "next/link";
import PropTypes from "prop-types";
import { useDashboardRole } from "@/shared/hooks/useDashboardRole";
import ProviderIcon from "@/shared/components/ProviderIcon";
import NotificationBell from "./NotificationBell";
import HeaderMenu from "@/shared/components/HeaderMenu";
import HeaderLanguage from "@/shared/components/HeaderLanguage";
import { useHeaderSearchStore } from "@/store/headerSearchStore";
import { useUiStore } from "@/store/uiStore";
import { useModKey } from "@/shared/hooks/useModKey";
import CommandPalette from "@/shared/components/CommandPalette";
import { OAUTH_PROVIDERS, APIKEY_PROVIDERS } from "@/shared/constants/config";
import { MEDIA_PROVIDER_KINDS, AI_PROVIDERS } from "@/shared/constants/providers";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { translate, useTf } from "@/i18n/runtime";

const getPageInfo = (pathname) => {
  if (!pathname) return { title: "", description: "", breadcrumbs: [] };

  // Media provider detail: /dashboard/media-providers/[kind]/[id]
  const mediaDetailMatch = pathname.match(/\/media-providers\/([^/]+)\/([^/]+)$/);
  if (mediaDetailMatch) {
    const kindId = mediaDetailMatch[1];
    const providerId = mediaDetailMatch[2];
    const kindConfig = MEDIA_PROVIDER_KINDS.find((k) => k.id === kindId);
    const provider = AI_PROVIDERS[providerId];
    return {
      title: provider?.name || providerId,
      description: "",
      breadcrumbs: [
        { label: "Media Providers", href: `/dashboard/media-providers/${kindId}` },
        { label: kindConfig?.label || kindId, href: `/dashboard/media-providers/${kindId}` },
        { label: provider?.name || providerId, image: getProviderIconSrc(providerId) },
      ],
    };
  }

  // Media provider kind: /dashboard/media-providers/[kind]
  const mediaKindMatch = pathname.match(/\/media-providers\/([^/]+)$/);
  if (mediaKindMatch) {
    const kindId = mediaKindMatch[1];
    const kindConfig = MEDIA_PROVIDER_KINDS.find((k) => k.id === kindId);
    return {
      title: kindConfig?.label || kindId,
      description: `Manage your ${kindConfig?.label || kindId} providers`,
      icon: kindConfig?.icon || "perm_media",
      breadcrumbs: [],
    };
  }

  // Provider detail page: /dashboard/providers/[id]
  const providerMatch = pathname.match(/\/providers\/([^/]+)$/);
  if (providerMatch) {
    const providerId = providerMatch[1];
    const providerInfo =
      OAUTH_PROVIDERS[providerId] || APIKEY_PROVIDERS[providerId];
    if (providerInfo) {
      return {
        title: providerInfo.name,
        description: "",
        breadcrumbs: [
          { label: "Providers", href: "/dashboard/providers" },
          {
            label: providerInfo.name,
            image: getProviderIconSrc(providerInfo.id),
          },
        ],
      };
    }
  }

  if (pathname.includes("/providers") && !pathname.includes("/media-providers"))
    return {
      title: "Providers",
      description: "Manage your AI provider connections",
      icon: "dns",
      breadcrumbs: [],
    };
  if (pathname.includes("/combos"))
    return {
      title: "Combos",
      description: "Model combos with fallback",
      icon: "layers",
      breadcrumbs: [],
    };
  if (pathname.includes("/usage"))
    return {
      title: "Usage & Analytics",
      description:
        "Monitor your API usage, token consumption, and request logs",
      icon: "bar_chart",
      breadcrumbs: [],
    };
  if (pathname.includes("/auth-files"))
    return {
      title: "Auth Files",
      description: "Map provider credentials stored in the local database",
      icon: "vpn_key",
      breadcrumbs: [],
    };
  if (pathname.includes("/quota"))
    return {
      title: "Quota Tracker",
      description: "Track and manage your API quota limits",
      icon: "data_usage",
      breadcrumbs: [],
    };
  if (pathname.includes("/mitm"))
    return {
      title: "MITM Proxy",
      description: "Intercept CLI tool traffic and route through ProxyRoute",
      icon: "security",
      breadcrumbs: [],
    };
  if (pathname.includes("/pricing"))
    return {
      title: "Pricing",
      description: "What every model costs, where the price comes from, and custom overrides",
      icon: "payments",
      breadcrumbs: [],
    };
  if (pathname.includes("/token-saver"))
    return {
      title: "Token Saver",
      description: "Compress prompts and outputs to save tokens",
      icon: "savings",
      breadcrumbs: [],
    };
  if (pathname.includes("/cli-tools"))
    return {
      title: "CLI Tools",
      description: "Configure CLI tools",
      icon: "terminal",
      breadcrumbs: [],
    };
  if (pathname.includes("/proxy-pools"))
    return {
      title: "Proxy Pools",
      description: "Manage your proxy pool configurations",
      icon: "lan",
      breadcrumbs: [],
    };
  if (pathname.includes("/skills"))
    return {
      title: "Agent Skills",
      description: "Copy a link and paste to your AI to use ProxyRoute — no install needed",
      icon: "extension",
      breadcrumbs: [],
    };
  if (pathname.includes("/endpoint"))
    return {
      title: "Endpoint",
      description: "API endpoint configuration",
      icon: "api",
      breadcrumbs: [],
    };
  if (pathname.includes("/profile"))
    return {
      title: "Settings",
      description: "Manage your preferences",
      icon: "settings",
      breadcrumbs: [],
    };
  if (pathname.includes("/translator"))
    return {
      title: "Translator",
      description: "Debug translation flow between formats",
      icon: "translate",
      breadcrumbs: [],
    };
  if (pathname.includes("/console-log"))
    return {
      title: "Console Log",
      description: "Live server console output",
      icon: "monitor",
      breadcrumbs: [],
    };
  if (pathname === "/dashboard")
    return {
      title: "Overview",
      description: "Gateway traffic, tokens and spend at a glance",
      icon: "home",
      breadcrumbs: [],
    };
  return { title: "", description: "", breadcrumbs: [] };
};

export default function Header({ onMenuClick, showMenuButton = true }) {
  const tf = useTf();
  const pathname = usePathname();
  const router = useRouter();
  const { role, displayName, loginMethod } = useDashboardRole();

  // Memoize page info to prevent unnecessary recalculations
  const pageInfo = useMemo(() => getPageInfo(pathname), [pathname]);
  const { title, description, icon, breadcrumbs } = pageInfo;
  const openPalette = useUiStore((s) => s.openPalette);
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const searchVisible = useHeaderSearchStore((s) => s.visible);
  const mod = useModKey();

  // Window title tracks the current screen, like a desktop app.
  useEffect(() => {
    const leaf = breadcrumbs.length ? breadcrumbs[breadcrumbs.length - 1].label : title;
    document.title = leaf ? `${translate(leaf)} · ProxyRoute` : "ProxyRoute";
  }, [breadcrumbs, title]);

  const handleLogout = async () => {
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (res.ok) {
        router.replace("/login");
        router.refresh();
      }
    } catch (err) {
      console.error("Failed to logout:", err);
    }
  };

  const crumbs = breadcrumbs.length > 0
    ? breadcrumbs
    : title && pathname !== "/dashboard"
      ? [{ label: title, icon }]
      : [];

  return (
    <header className="app-chrome shrink-0 z-20 bg-bg">
      {/* Row 1 — breadcrumb pills + global actions */}
      <div className="flex h-[52px] items-center justify-between gap-3 border-b border-border px-3 lg:px-4">
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          {showMenuButton && (
            <button
              onClick={onMenuClick}
              className="lg:hidden flex size-8 items-center justify-center rounded-[8px] border border-border bg-surface text-text-muted hover:text-text-main"
              aria-label="Open menu"
            >
              <span className="material-symbols-outlined text-[18px]">menu</span>
            </button>
          )}
          {sidebarCollapsed && (
            <button
              type="button"
              onClick={toggleSidebar}
              data-tip={tf("Show sidebar  {mod}B", { mod })}
              data-tip-pos="bottom"
              aria-label="Show sidebar"
              className="hidden lg:flex size-8 items-center justify-center rounded-[8px] border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2"
            >
              <span className="material-symbols-outlined text-[18px]">keyboard_double_arrow_right</span>
            </button>
          )}
          <Crumb href={role === "admin" ? "/dashboard" : undefined} icon="home" label="Dashboard" current={crumbs.length === 0} />
          {crumbs.map((crumb, index) => (
            <Crumb
              key={`${crumb.label}-${crumb.href || "current"}`}
              href={crumb.href && role === "admin" ? crumb.href : undefined}
              image={crumb.image}
              label={translate(crumb.label)}
              current={index === crumbs.length - 1}
              className={index < crumbs.length - 1 ? "hidden sm:inline-flex" : ""}
            />
          ))}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {displayName && (loginMethod === "OIDC" || loginMethod === "SAML") && (
            <div
              className="hidden md:flex h-8 max-w-[220px] items-center gap-1.5 rounded-[8px] border border-border bg-surface px-2.5 text-xs text-text-muted"
              title={displayName}
            >
              <span className="material-symbols-outlined text-[15px] text-brand-400">person</span>
              <span className="truncate">{displayName}</span>
              <span className="shrink-0 rounded-[4px] bg-brand-500/15 px-1.5 py-px text-[10px] font-medium text-brand-300">
                {loginMethod}
              </span>
            </div>
          )}
          <HeaderSearch />
          {!searchVisible && (
            <button
              type="button"
              onClick={openPalette}
              className="hidden sm:flex h-8 w-[220px] items-center gap-2 rounded-[8px] border border-border bg-surface pl-2.5 pr-1.5 text-[13px] text-text-subtle hover:border-text-subtle/40 hover:text-text-muted transition-colors"
              aria-label="Open command palette"
            >
              <span className="material-symbols-outlined text-[16px]">search</span>
              <span className="flex-1 text-left">Search…</span>
              <span className="kbd">{mod}</span>
              <span className="kbd">K</span>
            </button>
          )}
          {role && <NotificationBell admin={role === "admin"} />}
          <HeaderLanguage />
          <HeaderMenu admin={role === "admin"} onLogout={handleLogout} />
        </div>
      </div>

      {/* Row 2 — consistent context bar: what you are looking at, always in the same spot */}
      {title && pathname !== "/dashboard" && (
        <div className="flex h-[48px] items-center gap-2 border-b border-border px-3 lg:px-4">
          <div className="flex h-8 min-w-0 items-center gap-2 rounded-[8px] border border-border bg-surface px-2.5">
            <span className="flex size-[18px] shrink-0 items-center justify-center rounded-[5px] bg-brand-500/20 text-brand-400">
              <span className="material-symbols-outlined text-[13px]">{icon || "hub"}</span>
            </span>
            <span className="truncate text-[13px] text-text-main">{translate(title)}</span>
          </div>
          {description && (
            <p className="hidden md:block truncate text-[12.5px] text-text-subtle">
              {translate(description)}
            </p>
          )}
        </div>
      )}
      <CommandPalette admin={role === "admin"} onLogout={handleLogout} />
    </header>
  );
}

function Crumb({ href, icon, image, label, current, className = "" }) {
  const cls = `inline-flex h-8 min-w-0 items-center gap-1.5 rounded-[8px] border px-2.5 text-[13px] transition-colors ${
    current
      ? "border-border bg-surface text-text-main"
      : "border-border/70 text-text-muted hover:text-text-main hover:bg-surface-2"
  } ${className}`;
  const inner = (
    <>
      {icon && <span className="material-symbols-outlined text-[16px]">{icon}</span>}
      {image && (
        <ProviderIcon
          src={image}
          alt={label}
          size={16}
          className="object-contain rounded max-w-[16px] max-h-[16px] shrink-0"
          fallbackText={String(label).slice(0, 2).toUpperCase()}
        />
      )}
      <span className="truncate">{label}</span>
    </>
  );
  if (href && !current) return <Link href={href} className={cls}>{inner}</Link>;
  return <span className={cls} aria-current={current ? "page" : undefined}>{inner}</span>;
}

Crumb.propTypes = {
  href: PropTypes.string,
  icon: PropTypes.string,
  image: PropTypes.string,
  label: PropTypes.node,
  current: PropTypes.bool,
  className: PropTypes.string,
};

function HeaderSearch() {
  const visible = useHeaderSearchStore((s) => s.visible);
  const query = useHeaderSearchStore((s) => s.query);
  const placeholder = useHeaderSearchStore((s) => s.placeholder);
  const setQuery = useHeaderSearchStore((s) => s.setQuery);

  if (!visible) return null;

  return (
    <div className="relative w-[160px] sm:w-[240px]">
      <span className="material-symbols-outlined absolute left-2.5 top-1/2 -translate-y-1/2 text-text-muted text-[16px] pointer-events-none">
        search
      </span>
      <input
        type="text"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={placeholder}
        className="w-full h-8 pl-8 pr-7 rounded-[8px] border border-border bg-surface text-[13px] placeholder:text-text-subtle focus:outline-none focus:border-brand-500/60 transition-colors"
      />
      {query && (
        <button
          type="button"
          onClick={() => setQuery("")}
          className="absolute right-1 top-1/2 -translate-y-1/2 text-text-muted hover:text-text-main p-0.5 rounded"
          aria-label="Clear search"
        >
          <span className="material-symbols-outlined text-[16px]">close</span>
        </button>
      )}
    </div>
  );
}

Header.propTypes = {
  onMenuClick: PropTypes.func,
  showMenuButton: PropTypes.bool,
};
