"use client";

import { useEffect, useState } from "react";
import { translate } from "@/i18n/runtime";

import Badge from "./Badge";
import Button from "./Button";
import { eventLabels } from "@/shared/constants/notificationTypes";

const url = "/api/notifications";
export default function NotificationBell({ admin }) {
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(null);
  const [page, setPage] = useState({ notifications: [], unread: 0 });
  const [error, setError] = useState(false);
  const [version, refresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const res = await fetch(url + (cursor ? "?before=" + cursor : ""), {
          signal: controller.signal,
          cache: "no-store",
        });
        if (!res.ok) throw Error();
        const data = await res.json();
        if (!controller.signal.aborted) {
          setPage(data);
          setError(false);
        }
      } catch {
        if (!controller.signal.aborted) setError(true);
      }
    };
    load();
    const timer = setInterval(load, 60_000);
    return () => {
      clearInterval(timer);
      controller.abort();
    };
  }, [cursor, version, open]);
  async function mark(id) {
    if (!admin) return;
    try {
      const res = await fetch(url, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id }),
      });
      if (!res.ok) throw Error();
      refresh((v) => v + 1);
    } catch {
      setError(true);
    }
  }
  return (
    <div className="relative">
      <button
        type="button"
        aria-expanded={open}
        aria-label={translate("Notifications") + " (" + page.unread + ")"}
        className="relative flex size-8 items-center justify-center rounded-[8px] border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
        onClick={() => {
          setCursor(null);
          setOpen(!open);
        }}
      >
        <span aria-hidden="true" className="material-symbols-outlined text-[18px]">
          notifications
        </span>
        {page.unread > 0 && (
          <Badge
            size="sm"
            variant="primary"
            className="absolute -right-1 -top-1 bg-surface px-1 ring-1 ring-border"
          >
            {page.unread}
          </Badge>
        )}
      </button>
      {open && (
        <section
          aria-label={translate("Notifications")}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.currentTarget.previousElementSibling?.focus();
              setOpen(false);
            }
          }}
          className="fixed right-2 sm:absolute sm:right-0 sm:top-full mt-2 w-96 max-w-[95vw] max-h-[70vh] overflow-y-auto z-50 rounded-[10px] border border-border bg-surface py-1 animate-in fade-in zoom-in-95 duration-150"
        >
          <h2 className="border-b border-border-subtle px-4 py-2 text-[15px] font-medium tracking-tight text-text-main">
            Notifications
          </h2>
          {error && (
            <p role="alert" className="px-4 py-2 text-[13px] text-danger">
              Could not load notifications
            </p>
          )}
          {!error && !page.notifications.length && (
            <p className="px-4 py-2 text-[13px] text-text-muted">No notifications</p>
          )}
          <ul className="divide-y divide-border-subtle">
            {page.notifications.map((n) => (
              <li key={n.id} className="border-b border-border-subtle px-4 py-2.5 text-[13px] last:border-0 hover:bg-surface-2/50">
                <strong className="font-medium">{translate(eventLabels[n.type])}</strong>
                {n.state !== "info" && (
                  <> · <span>{translate(n.state === "open" ? "Open incident" : "Resolved")}</span></>
                )}
                <div className="break-words text-text-muted">
                  {n.label} {n.target}
                </div>
                <time dateTime={new Date(n.lastAt).toISOString()}>
                  {new Date(n.lastAt).toLocaleString()}
                </time>
                {admin && !n.readAt && (
                  <Button size="sm" variant="ghost" className="ml-2" onClick={() => mark(n.id)}>
                    Mark as read
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {cursor && (
            <Button size="sm" variant="ghost" className="ml-2" onClick={() => setCursor(null)}>
              Latest
            </Button>
          )}
          {page.notifications.length === 100 && (
            <Button size="sm" variant="ghost" onClick={() => setCursor(page.notifications.at(-1).id)}>
              Older notifications
            </Button>
          )}
        </section>
      )}
    </div>
  );
}
