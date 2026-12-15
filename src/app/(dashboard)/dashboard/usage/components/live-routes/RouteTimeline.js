"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { UNASSIGNED, accountKeyOf, assignTimelineLanes, barGeometry, chooseTimelineStep, maskEmail, shortId, timelineRecords } from "@/shared/utils/liveRoutes";
import { modelColor } from "./modelPalette";
import RouteTooltip from "./RouteTooltip";

function timeLabel(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour12: false,
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

function sparkline(records, start, windowMs, now) {
  const buckets = Array.from({ length: 12 }, () => 0);
  for (const record of records) {
    const index = Math.min(11, Math.max(0, Math.floor(((record.startedAt - start) / windowMs) * 12)));
    buckets[index] += 1;
  }
  const max = Math.max(1, ...buckets);
  let last = -1;
  buckets.forEach((value, index) => { if (value > 0) last = index; });
  return buckets.map((value, index) => (
    <span
      key={`${index}-${value}`}
      className={`w-[3px] rounded-[1px] ${index === last ? "bg-highlight" : value ? "bg-text-subtle/60" : "bg-surface-3"}`}
      style={{ height: `${Math.max(2, (value / max) * 14)}px` }}
    />
  ));
}

function groupRecords(records) {
  const providers = new Map();
  for (const record of records) {
    const key = record.connectionId ? record.providerName || record.provider || "Live" : "Not routed";
    const account = accountKeyOf(record);
    if (!providers.has(key)) providers.set(key, new Map());
    const accounts = providers.get(key);
    if (!accounts.has(account)) accounts.set(account, []);
    accounts.get(account).push(record);
  }
  return [...providers.entries()].map(([provider, accounts]) => ({
    provider,
    rows: [...accounts.entries()].map(([account, accountRecords]) => ({ account, records: accountRecords })),
  }));
}

export default function RouteTimeline({ records, windowMs, reveal, filter, paused = false, onFilter }) {
  const router = useRouter();
  const scrollRef = useRef(null);
  const [hover, setHover] = useState(null);
  const [pointer, setPointer] = useState({ x: 0, y: 0 });
  const [follow, setFollow] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const frozenNow = useRef(now);

  useEffect(() => {
    if (paused) return undefined;
    let frame;
    const tick = timestamp => {
      if (document.visibilityState !== "hidden") {
        frozenNow.current = Date.now();
        setNow(frozenNow.current);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [paused]);

  const start = now - windowMs;
  // Bars move with time: anything still overlapping the window stays, and slides out on the left.
  const visibleRecords = timelineRecords(records, start, now);
  const groups = groupRecords(visibleRecords);
  const step = chooseTimelineStep(windowMs);
  const ticks = useMemo(() => {
    const values = [];
    const first = Math.ceil(start / step) * step;
    for (let timestamp = first; timestamp <= now; timestamp += step) values.push(timestamp);
    return values;
  }, [now, start, step]);
  const tickLeft = timestamp => `${((timestamp - start) / windowMs) * 100}%`;
  // Grid lines sit on the tick timestamps, so they scroll together with the bars and labels.
  const gridLines = ticks.map(timestamp => (
    <span key={timestamp} aria-hidden="true" className="absolute inset-y-0 border-l border-dashed border-border" style={{ left: tickLeft(timestamp) }} />
  ));
  const hoverRecord = hover?.record || null;
  const handleBarClick = record => router.push(`/dashboard/usage?tab=details&requestId=${encodeURIComponent(record.id)}`);

  return (
    <div className="overflow-x-auto rounded-[10px] border border-border bg-surface" ref={scrollRef} onScroll={() => setFollow(false)}>
      <div className="min-w-[900px]">
        <div className="grid grid-cols-[220px_minmax(680px,1fr)] border-b border-border bg-surface-2/40 text-[12px] text-text-subtle max-lg:grid-cols-[140px_minmax(680px,1fr)]">
          <div className="flex items-center gap-1.5 p-3 text-text-main">
            <span className="material-symbols-outlined text-[15px] text-text-subtle">timeline</span>
            Activity
          </div>
          <div className="relative min-h-[42px] overflow-hidden p-3">
            {gridLines}
            {ticks.map(timestamp => <span key={timestamp} className="absolute bottom-1.5 -translate-x-1/2 font-mono text-[10px] text-text-subtle" style={{ left: tickLeft(timestamp) }}>{timeLabel(timestamp)}</span>)}
            <span className="absolute right-2 top-1.5 inline-flex items-center gap-1 rounded-[4px] bg-brand-500 px-1.5 py-px text-[10px] font-medium text-white">Now</span>
            <span className="absolute bottom-0 right-0 top-0 border-l border-brand-500" />
          </div>
        </div>
        {groups.length ? groups.map(group => (
          <section key={group.provider}>
            <div className="flex items-center gap-2 border-b border-border bg-bg-alt px-3 py-1.5 text-[12px] text-text-subtle">
              <i className="size-1.5 rounded-full bg-text-subtle/70" />
              {group.provider}
            </div>
            {group.rows.map(({ account, records: accountRecords }) => {
              const lanes = assignTimelineLanes(accountRecords, now);
              const rowHeight = Math.max(44, 20 + Math.max(1, ...lanes.map(item => item.lane + 1)) * 18);
              const dimAccount = filter && !(filter.kind === "account" && filter.id === account);
              return (
                <div key={account} className={`grid grid-cols-[220px_minmax(680px,1fr)] border-b border-border last:border-0 max-lg:grid-cols-[140px_minmax(680px,1fr)] ${dimAccount ? "opacity-40" : ""}`} style={{ minHeight: rowHeight }}>
                  <button type="button" className="focus-ring flex min-w-0 flex-col justify-center gap-1 border-r border-border p-3 text-left hover:bg-surface-2/40" onClick={() => onFilter?.({ kind: "account", id: account })}>
                    <span className="truncate text-[12.5px] text-text-main">{account === UNASSIGNED ? "Unassigned" : maskEmail(accountRecords[0].accountLabel || account, reveal)}</span>
                    <span className="truncate font-mono text-[10px] text-text-muted">{account === UNASSIGNED ? "—" : shortId(account)}</span>
                    <span className="mt-0.5 flex h-4 items-end gap-[2px]">{sparkline(accountRecords, start, windowMs, now)}</span>
                  </button>
                  <div className="relative overflow-hidden" onMouseMove={event => hover && setPointer({ x: event.clientX, y: event.clientY })}>
                    {gridLines}
                    <span className="absolute bottom-0 right-0 top-0 border-l border-brand-500" />
                    {lanes.map(({ record, lane }) => {
                      const { left, width } = barGeometry(record, start, now, windowMs);
                      const color = modelColor(record.model);
                      const dim = filter && !(filter.kind === "account" && filter.id === account) && !(filter.kind === "model" && filter.id === record.model);
                      return (
                        <button
                          key={record.id}
                          type="button"
                          aria-label={`${record.model || "request"} ${record.status}`}
                          className={`focus-ring absolute h-1.5 rounded-full transition-[filter] hover:brightness-125 ${record.status === "running" ? "route-timeline-running" : ""} ${dim ? "opacity-20" : ""}`}
                          style={{ left: `${left}%`, width: `${width}%`, top: `${13 + lane * 18}px`, backgroundColor: color, boxShadow: `0 0 10px -2px ${color}`, backgroundImage: record.status === "running" ? "repeating-linear-gradient(135deg, transparent 0 5px, color-mix(in srgb, var(--color-surface) 45%, transparent) 5px 8px)" : undefined, "--route-model": color }}
                          onMouseEnter={event => { setHover({ record }); setPointer({ x: event.clientX, y: event.clientY }); }}
                          onMouseLeave={() => setHover(null)}
                          onClick={() => handleBarClick(record)}
                        >
                          <span className={`absolute -right-1 top-1/2 size-1.5 -translate-y-1/2 rounded-full ${record.status === "ok" ? "bg-success" : record.status === "error" ? "bg-danger" : "bg-text-muted"}`} />
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </section>
        )) : <div className="flex flex-col items-center gap-2 p-10 text-center text-[12.5px] text-text-subtle"><span className="material-symbols-outlined text-[20px]">sensors</span>No live requests in this window.</div>}
      </div>
      <div className="flex items-center justify-between border-t border-border px-3 py-2 text-[11.5px] text-text-subtle">
        <span>Local time</span>
        <button type="button" className={`focus-ring inline-flex items-center gap-1.5 rounded-[6px] px-1.5 py-0.5 hover:bg-surface-2 ${follow ? "text-brand-300" : "text-text-muted"}`} onClick={() => { setFollow(true); if (scrollRef.current) scrollRef.current.scrollLeft = scrollRef.current.scrollWidth; }}>{follow ? "Follow · now" : "Follow now"}</button>
      </div>
      {hoverRecord && <RouteTooltip record={hoverRecord} x={pointer.x} y={pointer.y} reveal={reveal} now={now} />}
      <style jsx>{`
        .route-timeline-running { animation: route-scan calc(var(--route-speed, 1.8s) * .7) linear infinite; }
        @keyframes route-scan { to { background-position: 16px 0; } }
        @media (prefers-reduced-motion: reduce) { .route-timeline-running { animation: none; } }
      `}</style>
    </div>
  );
}
