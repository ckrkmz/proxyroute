"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { translate, useTf } from "@/i18n/runtime";
import { UNASSIGNED, accountKeyOf, clientKeyOf, maskEmail, sessionKeyOf, shortId } from "@/shared/utils/liveRoutes";
import { modelColor, NEUTRAL } from "./modelPalette";
import RouteTooltip from "./RouteTooltip";

export const ROW = 34;
export const HEADER = 28;
// Model hub box: 2px border + 8px padding around a 20px title with 4px gap.
const HUB_BORDER = 2;
const HUB_PADDING = 8;
const HUB_TITLE = 24;
// Distance from the hub's top edge to the centre line of its first row, minus ROW / 2.
const MODEL_OFFSET = HUB_BORDER + HUB_PADDING + HUB_TITLE;
const HUB_CHROME = 2 * (HUB_BORDER + HUB_PADDING) + HUB_TITLE;
const BOTTOM_GAP = 12;
const COLUMN_X = {
  account: { left: 0, right: 240 },
  model: { left: 320, right: 480 },
  client: { left: 560, right: 770 },
  session: { left: 840, right: 1000 },
};

const COLUMNS = [
  ["account", "Entry · Accounts"],
  ["model", "Models"],
  ["client", "Harness / Client"],
  ["session", "Sessions"],
];

function nodeY(index) {
  return HEADER + index * ROW + ROW / 2;
}

function endpointId(nodes, id, kind) {
  return nodes.some(node => node.id === id) ? id : `${kind}:more`;
}

function endpointY(nodes, id, kind) {
  const resolved = endpointId(nodes, id, kind);
  const y = nodeY(Math.max(0, nodes.findIndex(node => node.id === resolved)));
  return kind === "model" ? y + MODEL_OFFSET : y;
}

function pathFor(from, to, y1, y2) {
  const bend = from + (to - from) * 0.5;
  return `M ${from} ${y1} C ${bend} ${y1}, ${bend} ${y2}, ${to} ${y2}`;
}

function NodeMeta({ node, kind, reveal, now, color }) {
  if (kind === "account") {
    return (
      <>
        <span className="block truncate text-[12.5px] text-text-main">
          {maskEmail(node.label, reveal)}
        </span>
        <span className="block truncate font-mono text-[10px] text-text-muted">
          {node.id === UNASSIGNED ? "Rejected before routing" : `${node.providerName || node.provider || "—"} · ${shortId(node.id)}`}
        </span>
      </>
    );
  }
  if (kind === "client") {
    const idle = node.inProgress === 0 && node.lastSeen
      ? ` · Idle ${Math.max(0, Math.floor((now - node.lastSeen) / 60000))} min`
      : "";
    return (
      <>
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[12.5px] text-text-main">{node.label}{node.version ? ` ${node.version}` : ""}</span>
          {node.keyName && (
            <span className="shrink-0 truncate rounded-[4px] bg-brand-500/15 px-1 py-px text-[10px] font-medium text-brand-300" title="API key" data-i18n-skip>
              {node.keyName}
            </span>
          )}
        </span>
        <span className="block truncate font-mono text-[10px] text-text-muted" data-i18n-skip title={[node.platform, node.ip].filter(Boolean).join(" · ")}>
          {[node.platform, node.ip, `${node.sessions} ${translate(node.sessions === 1 ? "session" : "sessions")}`].filter(Boolean).join(" · ")}
          {idle}
        </span>
      </>
    );
  }
  return (
    <span className={`flex min-w-0 items-center gap-1.5 font-mono text-[11.5px] ${node.status === "running" ? "text-text-main" : "text-text-muted"}`}>
      {color && <i className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
      <span className="truncate" title={node.short && node.short !== node.label ? node.label : undefined}>{node.short || node.label}</span>
    </span>
  );
}

// Live rows get a sweep running left→right (the direction traffic flows) tinted with the
// colour of the model carrying it; "still" (paused / reduced motion) keeps a static tint.
function flowProps(flow) {
  if (!flow) return {};
  return {
    "data-flow": flow.still ? "still" : "live",
    style: { "--flow-color": flow.color, "--flow-dur": `${flow.duration}s` },
  };
}

function NodeRow({ node, kind, reveal, active, color, now, flow, onSelect, onHover }) {
  if (node.kind === "more") {
    return (
      <button
        type="button"
        className="flex h-[34px] w-full items-center justify-between border-b border-border-subtle/60 px-2 text-left text-[12px] text-text-muted focus-visible:outline focus-visible:outline-2 focus-visible:outline-brand-500"
        onClick={() => onSelect?.(null)}
        onMouseEnter={event => onHover?.({ kind, node }, event)}
        onMouseLeave={() => onHover?.(null)}
      >
        <span>{node.label}</span>
        <span className="font-mono text-[10px]">×{node.requests} · ●{node.inProgress}</span>
      </button>
    );
  }
  const isAccount = kind === "account";
  const isClient = kind === "client";
  const isSession = kind === "session";
  const base = isAccount
    ? "flex h-[34px] w-full items-center gap-2 rounded-[8px] border border-border bg-surface px-2 text-left transition-colors"
    : "flex h-[34px] w-full items-center gap-2 rounded-[7px] px-2 text-left transition-colors";
  return (
    <button
      type="button"
      className={`${base} ${active ? "nav-active" : "hover:bg-surface-2/70"} focus-ring ${flow ? "route-flow" : ""} ${node.status !== "running" && isSession ? "text-text-muted" : ""}`}
      {...flowProps(flow)}
      onClick={() => onSelect?.({ kind, id: node.id })}
      onMouseEnter={event => onHover?.({ kind, node }, event)}
      onMouseLeave={() => onHover?.(null)}
      onFocus={event => onHover?.({ kind, node }, event)}
      onBlur={() => onHover?.(null)}
      onKeyDown={event => {
        if (event.key === "Escape") {
          onSelect?.(null);
          event.currentTarget.blur();
        }
        if (event.key === "Enter") onSelect?.({ kind, id: node.id });
      }}
    >
      {isAccount && (
        <span
          className="grid size-7 shrink-0 place-items-center rounded-full text-[10px] font-mono text-brand-300"
          style={{ background: `conic-gradient(var(--color-primary) ${(node.inProgress / Math.max(1, node.requests)) * 360}deg, var(--color-surface-3) 0)` }}
        >
          <span className="grid size-[22px] place-items-center rounded-full bg-surface">{node.inProgress}</span>
        </span>
      )}
      {isAccount && <ProviderIcon providerId={node.provider} size={18} alt="" fallbackText="" className="shrink-0" />}
      {isClient && <span className="size-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />}
      <span className={`min-w-0 flex-1 ${isSession ? "text-right" : ""}`}>
        <NodeMeta node={node} kind={kind} reveal={reveal} now={now} color={kind === "model" ? color : undefined} />
      </span>
      <span className="flex shrink-0 items-center gap-1.5 font-mono text-[10.5px] tabular-nums text-text-subtle">
        ×{node.requests}
        {node.inProgress > 0 && (
          <span className="inline-flex items-center gap-1 text-brand-300">
            <i className="size-1.5 animate-pulse rounded-full bg-brand-500" />
            {node.inProgress}
          </span>
        )}
      </span>
    </button>
  );
}

function ModelHub({ nodes, title, filter, flowFor, onSelect, onHover }) {
  return (
    <div className="rounded-[10px] border-2 border-border bg-surface p-2 shadow-[var(--shadow-elev)]">
      <div className="mb-1 flex h-5 items-center justify-between px-1 text-[11.5px] text-text-subtle">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="material-symbols-outlined text-[14px] text-brand-400">deployed_code</span>
          <span className="truncate">{title}</span>
        </span>
        <span className="rounded-[4px] border border-border px-1 font-mono text-[10px]">
          {nodes.reduce((sum, node) => sum + (node.kind === "more" ? node.moreCount : 1), 0)}
        </span>
      </div>
      {nodes.map(node => (
        <div key={node.id} className="h-[34px]">
          <NodeRow
            node={node}
            kind="model"
            color={node.kind === "more" ? NEUTRAL : modelColor(node.id)}
            active={filter?.kind === "model" && filter.id === node.id}
            flow={flowFor(node)}
            onSelect={onSelect}
            onHover={onHover}
          />
        </div>
      ))}
    </div>
  );
}

function MapColumn({ kind, title, alignRight = false, children }) {
  const { left, right } = COLUMN_X[kind];
  return (
    <div className="absolute inset-y-0" style={{ left: `${left / 10}%`, width: `${(right - left) / 10}%` }}>
      <div className={`h-7 px-2 text-[12px] text-text-subtle ${alignRight ? "text-right" : ""}`}>
        {title}
      </div>
      {children}
    </div>
  );
}

const subscribeMotion = callback => {
  const query = window.matchMedia("(prefers-reduced-motion: reduce)");
  query.addEventListener("change", callback);
  return () => query.removeEventListener("change", callback);
};
const reducedMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export default function RouteMap({ summary, reveal, filter, onFilter, speed = "1.8s" }) {
  const tf = useTf();
  const [hover, setHover] = useState(null);
  const [pointer, setPointer] = useState({ x: 0, y: 0 });
  const reduced = useSyncExternalStore(subscribeMotion, reducedMotion, () => false);
  // Draw in real pixels (no preserveAspectRatio="none" stretching): ports stay round,
  // strokes keep their width and particles move at an even pace.
  const canvasRef = useRef(null);
  const [canvasWidth, setCanvasWidth] = useState(976);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return undefined;
    const observer = new ResizeObserver(([entry]) => setCanvasWidth(Math.max(1, entry.contentRect.width)));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const px = x => (x / 1000) * canvasWidth;
  // Paused (speed "0s") or reduced motion: draw a static dashed spine instead of moving particles.
  const still = reduced || parseFloat(speed) === 0;
  const durationSec = Math.max(0.3, parseFloat(speed) || 1.8);
  // Colour of the busiest live band leaving each account / client, keyed by node id.
  const liveColor = useMemo(() => {
    const best = new Map();
    const take = (id, edge) => {
      if (!id || !(edge.inProgress > 0)) return;
      const prev = best.get(id);
      if (!prev || edge.inProgress > prev.inProgress) best.set(id, edge);
    };
    for (const edge of summary.accountModel || []) take(edge.account, edge);
    for (const edge of summary.modelClient || []) take(edge.client, edge);
    return new Map([...best].map(([id, edge]) => [id, modelColor(edge.model)]));
  }, [summary.accountModel, summary.modelClient]);
  const flowFor = (node, kind = "model") => {
    if (node.kind === "more" || !(node.inProgress > 0)) return undefined;
    const color = kind === "model" ? modelColor(node.id) : liveColor.get(node.id) || "var(--color-primary)";
    return { color, duration: durationSec * 1.4, still };
  };
  const visible = summary.visible || {
    accounts: summary.accounts,
    models: summary.models,
    clients: summary.clients,
    sessions: summary.sessions,
  };
  const rows = Math.max(...COLUMNS.map(([kind]) => visible[`${kind}s`].length), 1);
  // Tall enough for the longest column and for the hub box, so nothing overflows into a scrollbar.
  const hubHeight = HUB_CHROME + Math.max(1, visible.models.length) * ROW;
  const height = HEADER + Math.max(rows * ROW, hubHeight) + BOTTOM_GAP + 24;
  const recordForHover = useMemo(() => {
    if (!hover) return null;
    if (hover.edge) {
      return summary.records.find(record => record.model === hover.edge.model
        && (accountKeyOf(record)) === hover.edge.account)
        || summary.records.find(record => record.model === hover.edge.model);
    }
    const { node, kind } = hover;
    return summary.records.find(record => {
      const client = clientKeyOf(record);
      const session = sessionKeyOf(record);
      const id = kind === "account" ? (accountKeyOf(record))
        : kind === "client" ? client : kind === "session" ? session : record.model;
      return id === node?.id;
    });
  }, [hover, summary.records]);
  const handleHover = (value, event) => {
    setHover(value);
    if (event) setPointer({ x: event.clientX, y: event.clientY });
  };
  const edgeOpacity = edge => {
    if (!hover) return 0.38;
    if (hover.edge === edge) return 0.92;
    if (hover.node?.id && [edge.account, edge.model, edge.client, edge.session].includes(hover.node.id)) return 0.92;
    if (hover.node?.kind === "more") {
      const endpoint = edge[hover.kind];
      const nodes = visible[`${hover.kind}s`];
      if (hover.node.id === `${hover.kind}:more` && endpoint && !nodes.some(node => node.id === endpoint)) return 0.92;
    }
    return 0.12;
  };
  const renderEdge = (edge, kind, index) => {
    const sourceKind = kind === "accountModel" ? "account" : kind === "modelClient" ? "model" : "client";
    const targetKind = kind === "accountModel" ? "model" : kind === "modelClient" ? "client" : "session";
    const sourceNodes = visible[`${sourceKind}s`];
    const targetNodes = visible[`${targetKind}s`];
    const from = px(COLUMN_X[sourceKind].right);
    const to = px(COLUMN_X[targetKind].left);
    const y1 = endpointY(sourceNodes, edge[sourceKind], sourceKind);
    const y2 = endpointY(targetNodes, edge[targetKind], targetKind);
    const color = modelColor(edge.model);
    const edgeMax = Math.max(1, ...(summary[kind] || []).map(item => item.requests));
    const width = 3 + 13 * (edge.requests / edgeMax);
    const opacity = edgeOpacity(edge);
    const lit = opacity > 0.5;
    const live = edge.inProgress > 0;
    const d = pathFor(from, to, y1, y2);
    const key = `${kind}-${edge.account || edge.client || ""}-${edge.model || ""}-${edge.session || index}`;
    ports.push({ key: `${key}-a`, x: from, y: y1, color, opacity }, { key: `${key}-b`, x: to, y: y2, color, opacity });
    return (
      <g
        key={key}
        fill="none"
        strokeLinecap="round"
        className="cursor-pointer"
        onMouseEnter={event => handleHover({ edge }, event)}
        onMouseMove={event => setPointer({ x: event.clientX, y: event.clientY })}
        onMouseLeave={() => handleHover(null)}
      >
        {/* wide invisible hit area so thin bands are easy to hover */}
        <path d={d} stroke="transparent" strokeWidth={Math.max(width, 14)} />
        {/* soft ribbon: volume of traffic */}
        <path d={d} stroke={color} strokeOpacity={opacity * 0.42} strokeWidth={width} className="transition-[stroke-opacity] duration-200" />
        {/* crisp core line on the ribbon's spine */}
        <path
          d={d}
          stroke={color}
          strokeOpacity={Math.min(1, opacity + 0.3)}
          strokeWidth={lit ? 2 : 1.25}
          filter={lit ? "url(#route-glow)" : undefined}
          className="transition-[stroke-opacity] duration-200"
        />
        {live && still && (
          <path d={d} stroke="#fff" strokeOpacity={0.7} strokeWidth={1.5} strokeDasharray="3 7" />
        )}
        {live && !still && [0, 1, 2].map(i => (
          <circle key={i} r={2.6} fill="#fff" stroke={color} strokeWidth={1.5} filter="url(#route-glow)" opacity={opacity < 0.2 ? 0.35 : 1}>
            <animateMotion dur={`${durationSec}s`} begin={`${(-i * durationSec) / 3}s`} repeatCount="indefinite" path={d} />
          </circle>
        ))}
      </g>
    );
  };
  const ports = [];

  return (
    <div className="overflow-x-auto overflow-y-hidden rounded-[10px] border border-border bg-bg-alt">
      <div
        className="relative min-w-[900px] p-3"
        style={{
          height,
          backgroundImage: "radial-gradient(var(--color-border) 1px, transparent 1px)",
          backgroundSize: "16px 16px",
        }} onMouseMove={event => hover && setPointer({ x: event.clientX, y: event.clientY })}>
        <div ref={canvasRef} aria-hidden="true" className="pointer-events-none absolute inset-3" />
        <svg aria-hidden="true" className="pointer-events-auto absolute inset-3 z-0 h-[calc(100%-1.5rem)] w-[calc(100%-1.5rem)] overflow-visible" viewBox={`0 0 ${canvasWidth} ${height - 24}`}>
          <defs>
            <filter id="route-glow" x="-50%" y="-50%" width="200%" height="200%">
              <feGaussianBlur stdDeviation="2.2" result="blur" />
              <feMerge>
                <feMergeNode in="blur" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>
          {summary.accountModel?.map((edge, i) => renderEdge(edge, "accountModel", i))}
          {summary.modelClient?.map((edge, i) => renderEdge(edge, "modelClient", i))}
          {summary.clientSession?.map((edge, i) => renderEdge(edge, "clientSession", i))}
          {/* connection ports where each band meets its node */}
          {ports.map(port => (
            <circle
              key={port.key}
              cx={port.x}
              cy={port.y}
              r={3.5}
              fill="var(--color-bg-alt)"
              stroke={port.color}
              strokeWidth={1.75}
              strokeOpacity={Math.min(1, port.opacity + 0.4)}
              pointerEvents="none"
            />
          ))}
        </svg>
        {/* Columns share COLUMN_X with the SVG bands, so every band ends on its node's edge. */}
        <div className="absolute inset-3 z-10">
          <MapColumn kind="account" title={tf("Entry · Accounts · {count}", { count: summary.accounts.length })}>
            {visible.accounts.map(node => (
              <NodeRow key={node.id} node={node} kind="account" reveal={reveal} now={summary.asOf} flow={flowFor(node, "account")}
                active={filter?.kind === "account" && filter.id === node.id} onSelect={onFilter} onHover={handleHover} />
            ))}
          </MapColumn>
          <MapColumn kind="model" title="Model">
            <ModelHub nodes={visible.models} title={summary.comboName || "Models"}
              filter={filter} flowFor={flowFor} onSelect={onFilter} onHover={handleHover} />
          </MapColumn>
          <MapColumn kind="client" title={tf("Harness / Client · {count}", { count: summary.clients.length })}>
            {visible.clients.map(node => (
              <NodeRow key={node.id} node={node} kind="client" reveal={reveal} now={summary.asOf} color={NEUTRAL} flow={flowFor(node, "client")}
                active={filter?.kind === "client" && filter.id === node.id} onSelect={onFilter} onHover={handleHover} />
            ))}
          </MapColumn>
          <MapColumn kind="session" title={tf("Sessions · {count}", { count: summary.sessions.length })} alignRight>
            {visible.sessions.map(node => (
              <NodeRow key={node.id} node={node} kind="session" reveal={reveal} now={summary.asOf}
                active={filter?.kind === "session" && filter.id === node.id} onSelect={onFilter} onHover={handleHover} />
            ))}
          </MapColumn>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border bg-surface px-3 py-2 text-[11.5px] text-text-muted">
        <span className="inline-flex items-center gap-1.5">
          <i className={`size-1.5 rounded-full ${summary.records.length ? "animate-pulse bg-brand-500" : "bg-text-subtle"}`} />
          {summary.records.length ? "Following · now" : "Waiting for traffic"}
        </span>
        {summary.models.slice(0, 8).map(model => (
          <span key={model.id} className="inline-flex items-center gap-1.5 rounded-[5px] border border-border px-1.5 py-px font-mono text-[11px]">
            <i className="size-1.5 rounded-full" style={{ backgroundColor: modelColor(model.id) }} />
            {model.id}
          </span>
        ))}
      </div>
      {recordForHover && <RouteTooltip record={recordForHover} x={pointer.x} y={pointer.y} reveal={reveal} now={summary.asOf} />}
    </div>
  );
}
