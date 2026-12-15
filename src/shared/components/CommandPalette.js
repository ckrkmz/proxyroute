"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import PropTypes from "prop-types";
import { useRouter } from "next/navigation";
import { cn } from "@/shared/utils/cn";
import { useUiStore } from "@/store/uiStore";
import { useTheme } from "@/shared/hooks/useTheme";
import { useModKey } from "@/shared/hooks/useModKey";
import { MEDIA_PROVIDER_KINDS } from "@/shared/constants/providers";
import {
  navItems,
  overviewItems,
  manageItems,
  monitorItems,
  VISIBLE_MEDIA_KINDS,
  COMBINED_WEB_ITEM,
} from "./Sidebar";

function buildCommands({ admin, isDark, router, toggleTheme, toggleSidebar, onLogout }) {
  const go = (href) => () => router.push(href);
  const pages = admin
    ? [
        ...overviewItems.map((i) => ({ ...i, group: "Overview" })),
        ...manageItems.map((i) => ({ ...i, group: "Manage" })),
        ...MEDIA_PROVIDER_KINDS.filter((k) => VISIBLE_MEDIA_KINDS.includes(k.id)).map((k) => ({
          href: `/dashboard/media-providers/${k.id}`,
          label: `Media · ${k.label}`,
          icon: k.icon,
          group: "Manage",
        })),
        { ...COMBINED_WEB_ITEM, label: `Media · ${COMBINED_WEB_ITEM.label}`, group: "Manage" },
        ...monitorItems.map((i) => ({ ...i, group: "Monitor" })),
      ]
    : navItems.map((i) => ({ ...i, group: "Pages" }));

  const commands = pages.map((p) => ({
    id: `page:${p.href}`,
    group: p.group,
    label: p.label,
    icon: p.icon,
    hint: p.href.replace("/dashboard", "") || "/",
    run: go(p.href),
  }));

  commands.push(
    {
      id: "act:theme",
      group: "Actions",
      label: isDark ? "Switch to light theme" : "Switch to dark theme",
      icon: isDark ? "light_mode" : "dark_mode",
      keys: ["⇧", "mod", "L"],
      run: toggleTheme,
    },
    {
      id: "act:sidebar",
      group: "Actions",
      label: "Toggle sidebar",
      icon: "dock_to_right",
      keys: ["mod", "B"],
      run: toggleSidebar,
    },
    {
      id: "act:copy-endpoint",
      group: "Actions",
      label: "Copy endpoint URL",
      icon: "content_copy",
      run: () => navigator.clipboard?.writeText(`${window.location.origin}/v1`).catch(() => {}),
    },
  );
  if (onLogout) {
    commands.push({ id: "act:logout", group: "Actions", label: "Sign out", icon: "logout", run: onLogout });
  }
  return commands;
}

function score(cmd, q) {
  if (!q) return 1;
  const hay = `${cmd.label} ${cmd.group} ${cmd.hint || ""}`.toLowerCase();
  const needle = q.toLowerCase().trim();
  if (hay.startsWith(needle)) return 3;
  if (hay.includes(needle)) return 2;
  // subsequence match ("prv" → providers)
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i++;
  return i === needle.length ? 1 : 0;
}

export default function CommandPalette({ admin, onLogout }) {
  const open = useUiStore((s) => s.paletteOpen);
  const close = useUiStore((s) => s.closePalette);
  const toggle = useUiStore((s) => s.togglePalette);
  const toggleSidebar = useUiStore((s) => s.toggleSidebar);
  const { isDark, toggleTheme } = useTheme();
  const router = useRouter();
  const mod = useModKey();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listRef = useRef(null);

  // Global shortcuts: ⌘K palette, ⌘B sidebar, ⇧⌘L theme.
  useEffect(() => {
    const onKey = (e) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const k = e.key.toLowerCase();
      if (k === "k") {
        e.preventDefault();
        setQuery("");
        setActive(0);
        toggle();
      } else if (k === "b" && !e.shiftKey) {
        e.preventDefault();
        toggleSidebar();
      } else if (k === "," && admin) {
        e.preventDefault();
        router.push("/dashboard/profile");
      } else if (k === "l" && e.shiftKey) {
        e.preventDefault();
        toggleTheme();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [toggle, toggleSidebar, toggleTheme, admin, router]);

  const commands = useMemo(
    () => buildCommands({ admin, isDark, router, toggleTheme, toggleSidebar, onLogout }),
    [admin, isDark, router, toggleTheme, toggleSidebar, onLogout],
  );

  const results = useMemo(
    () =>
      commands
        .map((c) => ({ c, s: score(c, query) }))
        .filter((x) => x.s > 0)
        .sort((a, b) => b.s - a.s)
        .map((x) => x.c),
    [commands, query],
  );

  const groups = useMemo(() => {
    const out = [];
    for (const c of results) {
      const g = out.find((x) => x.name === c.group);
      if (g) g.items.push(c);
      else out.push({ name: c.group, items: [c] });
    }
    return out;
  }, [results]);
  const flat = groups.flatMap((g) => g.items);

  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  const run = (cmd) => {
    close();
    cmd?.run();
  };

  const onKeyDown = (e) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((a) => Math.min(flat.length - 1, a + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(0, a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      run(flat[active]);
    } else if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };

  let idx = -1;
  return (
    <div className="fixed inset-0 z-[90] flex items-start justify-center px-4 pt-[14vh]" role="dialog" aria-modal="true" aria-label="Command palette">
      <div className="absolute inset-0 bg-black/55 backdrop-blur-[2px] fade-in" onClick={close} />
      <div className="pop-in relative w-full max-w-[560px] overflow-hidden rounded-[12px] border border-border bg-surface shadow-[var(--shadow-elev)]">
        <div className="flex items-center gap-2.5 border-b border-border px-4">
          <span className="material-symbols-outlined text-[18px] text-text-subtle">search</span>
          <input
            autoFocus
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActive(0);
            }}
            onKeyDown={onKeyDown}
            placeholder="Search pages and actions…"
            className="h-12 flex-1 bg-transparent text-[14px] text-text-main placeholder:text-text-subtle focus:outline-none"
            aria-label="Search commands"
          />
          <span className="kbd">esc</span>
        </div>
        <div ref={listRef} className="max-h-[360px] overflow-y-auto p-1.5" role="listbox">
          {flat.length === 0 && (
            <p className="px-3 py-10 text-center text-[13px] text-text-subtle">No results for “{query}”</p>
          )}
          {groups.map((g) => (
            <div key={g.name} className="mb-1">
              <p className="px-2.5 pb-1 pt-2 text-[11px] font-medium uppercase tracking-[0.06em] text-text-subtle">{g.name}</p>
              {g.items.map((c) => {
                idx += 1;
                const i = idx;
                const on = i === active;
                return (
                  <button
                    key={c.id}
                    type="button"
                    role="option"
                    aria-selected={on}
                    data-idx={i}
                    onMouseMove={() => setActive(i)}
                    onClick={() => run(c)}
                    className={cn(
                      "flex h-9 w-full items-center gap-2.5 rounded-[8px] px-2.5 text-left text-[13px]",
                      on ? "nav-active" : "text-text-muted",
                    )}
                  >
                    <span className={cn("material-symbols-outlined text-[17px]", on ? "text-brand-300" : "text-text-subtle")}>
                      {c.icon}
                    </span>
                    <span className="flex-1 truncate">{c.label}</span>
                    {c.keys ? (
                      <span className="flex gap-1">
                        {c.keys.map((k) => (
                          <span key={k} className="kbd">{k === "mod" ? mod : k}</span>
                        ))}
                      </span>
                    ) : c.hint ? (
                      <span className="font-mono text-[11px] text-text-subtle">{c.hint}</span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
        <div className="flex items-center gap-4 border-t border-border px-4 py-2 text-[11px] text-text-subtle">
          <span className="flex items-center gap-1"><span className="kbd">↑</span><span className="kbd">↓</span> navigate</span>
          <span className="flex items-center gap-1"><span className="kbd">↵</span> open</span>
          <span className="ml-auto flex items-center gap-1"><span className="kbd">{mod}</span><span className="kbd">K</span> toggle</span>
        </div>
      </div>
    </div>
  );
}

CommandPalette.propTypes = {
  admin: PropTypes.bool,
  onLogout: PropTypes.func,
};
