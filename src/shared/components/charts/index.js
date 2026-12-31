"use client";

/**
 * Enigma chart kit — the chart vocabulary of the console, in one place.
 *
 *  ColumnChart   slim columns, one highlighted bar, dashed Avg line with an "Avg" flag
 *  StepChart     stepped area/line series (tokens-usage style)
 *  PairedBars    thin paired bars on a dark track (latency P50/P99 style)
 *  StatTabs      metric boxes with a coloured underline that drive a chart
 *  ChartLegend   dot legend ("● P50  ● P99")
 *  RankList      ranked rows with a share bar (top models / providers)
 *  Gauge         tick-arc gauge
 *  ActivityGrid  stacked square cells per bucket
 *  HeatGrid      weekday × hour square heatmap
 *  SegmentBar    tick-segmented progress (quota, limits)
 *  ShareBar      tiny inline share bar for table cells
 *  ChartEmpty    empty state with the same footprint as a chart
 */

import { useId } from "react";
import PropTypes from "prop-types";
import {
  ResponsiveContainer,
  ComposedChart,
  BarChart,
  Bar,
  Area,
  Line,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ReferenceLine,
} from "recharts";
import { cn } from "@/shared/utils/cn";

export const CHART = {
  amber: "#d97706",
  gold: "#e5b33a",
  highlight: "#ea6a2a",
  indigo: "#818cf8",
  teal: "#2dd4a7",
  rose: "#f43f5e",
  white: "var(--color-text-main)",
  track: "var(--color-surface-3)",
  grid: "var(--color-border)",
  tick: "var(--color-text-subtle)",
};

/** Categorical palette, amber-first, used when a chart needs many series. */
export const SERIES_PALETTE = ["#d97706", "#e5b33a", "#818cf8", "#2dd4a7", "#f472b6", "#60a5fa", "#a3e635", "#a3a29f"];

const axisTick = { fill: CHART.tick, fontSize: 11 };

// Axis labels drop a trailing ".0" ("280.0M" -> "280M"); tooltips keep full precision.
const tidy = (label) => String(label).replace(/\.0+(?=[A-Za-z%]|$)/, "");

/**
 * Width of the value axis, sized to the widest label the formatter will draw.
 * Recharts rounds the top tick up to a "nice" number (up to ~25% above the data
 * max), so a few candidates around the max are measured. ~6.6px per character
 * at 11px Inter/Geist, plus padding; clamped so tiny charts stay tight.
 */
export function axisWidth(data, keys, formatter = compactNumber) {
  let max = 0;
  for (const row of data || []) {
    for (const key of keys) max = Math.max(max, Math.abs(Number(row?.[key]) || 0));
  }
  const labels = [max, max * 1.25, max * 0.75, max / 2].map((v) => tidy(formatter(v)));
  const longest = Math.max(1, ...labels.map((l) => l.length));
  return Math.min(96, Math.max(32, Math.ceil(longest * 6.6) + 12));
}

const tickOf = (formatter) => (v) => tidy(formatter(v));
// Category highlight behind the hovered bar(s). stroke "none" matters: Recharts
// otherwise outlines the whole band with a light #ccc border.
const BAND_CURSOR = { fill: "var(--color-surface-2)", opacity: 0.55, stroke: "none" };

export const compactNumber = (n) => {
  const x = Number(n) || 0;
  const abs = Math.abs(x);
  if (abs >= 1e9) return `${(x / 1e9).toFixed(abs >= 1e10 ? 0 : 1)}B`;
  if (abs >= 1e6) return `${(x / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `${(x / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}K`;
  return String(Math.round(x * 100) / 100);
};

/* ------------------------------------------------------------------------ */

export function ChartTooltip({ active, payload, label, formatter = compactNumber, labelFormatter, names = {} }) {
  if (!active || !payload?.length) return null;
  return (
    <div className="pointer-events-none rounded-[8px] border border-border bg-surface px-3 py-2 text-[12px] shadow-[var(--shadow-elev)]">
      <p className="mb-1 text-text-subtle">{labelFormatter ? labelFormatter(label) : label}</p>
      {payload.map((p) => (
        <p key={p.dataKey} className="flex items-center gap-2 text-text-main">
          <span className="size-1.5 rounded-full" style={{ background: p.payload?.__color || p.color || p.fill }} />
          <span className="text-text-muted">{names[p.dataKey] || p.name || p.dataKey}</span>
          <span className="metric-value ml-auto pl-4">{formatter(p.value, p.dataKey)}</span>
        </p>
      ))}
    </div>
  );
}

ChartTooltip.propTypes = {
  active: PropTypes.bool,
  payload: PropTypes.array,
  label: PropTypes.any,
  formatter: PropTypes.func,
  labelFormatter: PropTypes.func,
  names: PropTypes.object,
};

/** "Avg" flag drawn at the left end of a ReferenceLine. */
function AvgFlag({ viewBox }) {
  if (!viewBox) return null;
  const { x, y } = viewBox;
  return (
    <g transform={`translate(${x},${y - 9})`} pointerEvents="none">
      <path d="M0 0 H26 L32 9 L26 18 H0 Z" fill={CHART.amber} />
      <text x={5} y={12.5} fontSize={10} fontWeight={500} fill="#fff">Avg</text>
    </g>
  );
}

AvgFlag.propTypes = { viewBox: PropTypes.object };

export function ChartEmpty({ height = 220, children = "No data for this period", icon = "bar_chart" }) {
  return (
    <div
      className="flex flex-col items-center justify-center gap-2 rounded-[8px] border border-dashed border-border text-[12.5px] text-text-subtle"
      style={{ height }}
    >
      <span className="material-symbols-outlined text-[20px]">{icon}</span>
      <span className="max-w-[320px] text-center text-pretty">{children}</span>
    </div>
  );
}

ChartEmpty.propTypes = { height: PropTypes.number, children: PropTypes.node, icon: PropTypes.string };

/* ------------------------------------------------------------------------ */

/**
 * Slim column chart with a highlighted bar (latest by default, or the max)
 * and a dashed average line carrying an "Avg" flag.
 */
export function ColumnChart({
  data,
  dataKey,
  xKey = "label",
  height = 220,
  formatter = compactNumber,
  xTickFormatter,
  labelFormatter,
  name,
  highlight = "last",
  showAvg = true,
  xAxisProps = {},
  color = CHART.highlight,
}) {
  const values = data.map((d) => Number(d[dataKey]) || 0);
  const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : 0;
  let hi = -1;
  if (highlight === "last") for (let i = values.length - 1; i >= 0; i--) { if (values[i] > 0) { hi = i; break; } }
  if (highlight === "max") hi = values.indexOf(Math.max(...values));
  const rows = data.map((d, i) => ({ ...d, __color: i === hi ? color : undefined }));

  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={rows} margin={{ top: 12, right: 4, left: 0, bottom: 0 }} barCategoryGap="22%">
        <CartesianGrid vertical={false} stroke={CHART.grid} strokeDasharray="3 4" />
        <XAxis
          dataKey={xKey}
          tickLine={false}
          axisLine={false}
          tick={axisTick}
          tickFormatter={xTickFormatter}
          minTickGap={28}
          {...xAxisProps}
        />
        <YAxis tickLine={false} axisLine={false} tick={axisTick} tickFormatter={tickOf(formatter)} width={axisWidth(rows, [dataKey], formatter)} />
        <Tooltip
          cursor={BAND_CURSOR}
          content={<ChartTooltip formatter={formatter} labelFormatter={labelFormatter || xTickFormatter} names={{ [dataKey]: name || dataKey }} />}
        />
        <Bar dataKey={dataKey} name={name} radius={[2, 2, 0, 0]} maxBarSize={18} isAnimationActive={false}>
          {rows.map((r, i) => (
            <Cell key={i} fill={r.__color || CHART.track} />
          ))}
        </Bar>
        {showAvg && avg > 0 && (
          <ReferenceLine
            y={avg}
            stroke={CHART.gold}
            strokeDasharray="5 4"
            ifOverflow="extendDomain"
            label={<AvgFlag />}
          />
        )}
      </BarChart>
    </ResponsiveContainer>
  );
}

ColumnChart.propTypes = {
  data: PropTypes.array.isRequired,
  dataKey: PropTypes.string.isRequired,
  xKey: PropTypes.string,
  height: PropTypes.number,
  formatter: PropTypes.func,
  xTickFormatter: PropTypes.func,
  labelFormatter: PropTypes.func,
  name: PropTypes.string,
  highlight: PropTypes.oneOf(["last", "max", "none"]),
  showAvg: PropTypes.bool,
  xAxisProps: PropTypes.object,
  color: PropTypes.string,
};

/* ------------------------------------------------------------------------ */

function isolatedStepDot(data, { key, color }) {
  if (data.length < 2) return undefined;

  const isolated = new Set();
  data.forEach((row, index) => {
    if (Number.isFinite(row?.[key]) &&
        !Number.isFinite(data[index - 1]?.[key]) &&
        !Number.isFinite(data[index + 1]?.[key])) {
      isolated.add(index);
    }
  });
  if (isolated.size === 0) return undefined;

  return function renderIsolatedDot({ index, cx, cy }) {
    if (!isolated.has(index)) return null;
    return <circle key={index} cx={cx} cy={cy} r={3} fill={color} />;
  };
}

/**
 * Stepped series chart. series: [{ key, name, color, area?: bool }]
 * The first area series gets a soft vertical gradient fill.
 */
export function StepChart({
  data,
  series,
  xKey = "label",
  height = 240,
  formatter = compactNumber,
  xTickFormatter,
  labelFormatter,
  showAvgOf,
}) {
  const gid = useId().replace(/:/g, "");
  const names = Object.fromEntries(series.map((s) => [s.key, s.name || s.key]));
  const avgVals = showAvgOf ? data.map((d) => Number(d[showAvgOf]) || 0) : [];
  const avg = avgVals.length ? avgVals.reduce((a, b) => a + b, 0) / avgVals.length : 0;
  return (
    <ResponsiveContainer width="100%" height={height}>
      <ComposedChart data={data} margin={{ top: 12, right: 4, left: 0, bottom: 0 }}>
        <defs>
          {series.filter((s) => s.area).map((s) => (
            <linearGradient key={s.key} id={`${gid}-${s.key}`} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={s.color} stopOpacity={0.32} />
              <stop offset="100%" stopColor={s.color} stopOpacity={0.02} />
            </linearGradient>
          ))}
        </defs>
        <CartesianGrid vertical={false} stroke={CHART.grid} strokeDasharray="3 4" />
        <XAxis dataKey={xKey} tickLine={false} axisLine={false} tick={axisTick} tickFormatter={xTickFormatter} minTickGap={32} />
        <YAxis tickLine={false} axisLine={false} tick={axisTick} tickFormatter={tickOf(formatter)} width={axisWidth(data, series.map((x) => x.key), formatter)} />
        <Tooltip
          cursor={{ stroke: CHART.grid, strokeDasharray: "3 4" }}
          content={<ChartTooltip formatter={formatter} labelFormatter={labelFormatter || xTickFormatter} names={names} />}
        />
        {series.map((s) => {
          const Series = s.area ? Area : Line;
          const dot = isolatedStepDot(data, s);
          return (
            <Series
              key={s.key}
              type="stepAfter"
              dataKey={s.key}
              name={names[s.key]}
              stroke={s.color}
              strokeWidth={1.25}
              {...(s.area ? { fill: `url(#${gid}-${s.key})` } : { dot: false })}
              {...(dot && { dot })}
              isAnimationActive={false}
              activeDot={{ r: 3, strokeWidth: 0, fill: s.color }}
            />
          );
        })}
        {avg > 0 && (
          <ReferenceLine y={avg} stroke={CHART.gold} strokeDasharray="5 4" ifOverflow="extendDomain" label={<AvgFlag />} />
        )}
      </ComposedChart>
    </ResponsiveContainer>
  );
}

StepChart.propTypes = {
  data: PropTypes.array.isRequired,
  series: PropTypes.arrayOf(
    PropTypes.shape({ key: PropTypes.string, name: PropTypes.string, color: PropTypes.string, area: PropTypes.bool }),
  ).isRequired,
  xKey: PropTypes.string,
  height: PropTypes.number,
  formatter: PropTypes.func,
  xTickFormatter: PropTypes.func,
  labelFormatter: PropTypes.func,
  showAvgOf: PropTypes.string,
};

/* ------------------------------------------------------------------------ */

/**
 * Thin paired bars over a full-height dark track — the latency P50/P99 look.
 * a / b: { key, name, color }
 */
export function PairedBars({ data, a, b, xKey = "label", height = 220, formatter = compactNumber, xTickFormatter }) {
  return (
    <ResponsiveContainer width="100%" height={height}>
      <BarChart data={data} margin={{ top: 8, right: 4, left: 0, bottom: 0 }} barGap={3} barCategoryGap="28%">
        <CartesianGrid vertical={false} stroke={CHART.grid} strokeDasharray="3 4" />
        <XAxis
          dataKey={xKey}
          tickLine={false}
          axisLine={false}
          tick={axisTick}
          interval={0}
          tickFormatter={xTickFormatter || ((v) => (String(v).length > 10 ? `${String(v).slice(0, 10)}…` : v))}
        />
        <YAxis tickLine={false} axisLine={false} tick={axisTick} tickFormatter={tickOf(formatter)} width={axisWidth(data, [a.key, b.key], formatter)} />
        <Tooltip
          cursor={BAND_CURSOR}
          content={<ChartTooltip formatter={formatter} names={{ [a.key]: a.name, [b.key]: b.name }} />}
        />
        <Bar dataKey={a.key} name={a.name} fill={a.color} maxBarSize={5} radius={[3, 3, 3, 3]} background={{ fill: "var(--color-surface-2)", radius: 3 }} isAnimationActive={false} />
        <Bar dataKey={b.key} name={b.name} fill={b.color} maxBarSize={5} radius={[3, 3, 3, 3]} background={{ fill: "var(--color-surface-2)", radius: 3 }} isAnimationActive={false} />
      </BarChart>
    </ResponsiveContainer>
  );
}

const seriesShape = PropTypes.shape({ key: PropTypes.string, name: PropTypes.string, color: PropTypes.string });
PairedBars.propTypes = {
  data: PropTypes.array.isRequired,
  a: seriesShape.isRequired,
  b: seriesShape.isRequired,
  xKey: PropTypes.string,
  height: PropTypes.number,
  formatter: PropTypes.func,
  xTickFormatter: PropTypes.func,
};

/* ------------------------------------------------------------------------ */

export function ChartLegend({ items, className }) {
  return (
    <div className={cn("flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] text-text-muted", className)}>
      {items.map((it) => (
        <span key={it.label} className="inline-flex items-center gap-1.5">
          <span className="size-1.5 rounded-full" style={{ background: it.color }} />
          {it.label}
        </span>
      ))}
    </div>
  );
}

ChartLegend.propTypes = {
  items: PropTypes.arrayOf(PropTypes.shape({ label: PropTypes.string, color: PropTypes.string })).isRequired,
  className: PropTypes.string,
};

/**
 * Metric boxes with a coloured underline. mode "single" → one active tab,
 * mode "toggle" → each box toggles its series.
 */
export function StatTabs({ items, active, onChange, mode = "single", className }) {
  const isOn = (k) => (mode === "single" ? active === k : !active?.[k]);
  return (
    <div className={cn("grid gap-1", className)} style={{ gridTemplateColumns: `repeat(${items.length}, minmax(0, 1fr))` }} role={mode === "single" ? "tablist" : undefined}>
      {items.map((it) => {
        const on = isOn(it.key);
        return (
          <button
            key={it.key}
            type="button"
            role={mode === "single" ? "tab" : undefined}
            aria-selected={mode === "single" ? on : undefined}
            aria-pressed={mode === "toggle" ? on : undefined}
            onClick={() => onChange(it.key)}
            className={cn(
              "focus-ring relative flex min-w-0 flex-col items-start gap-1 rounded-t-[6px] bg-surface-2/60 px-3 pb-3 pt-2.5 text-left transition-[opacity,background-color] hover:bg-surface-2",
              !on && "opacity-45",
            )}
          >
            <span className="truncate text-[12.5px] text-text-muted">{it.label}</span>
            <span className="metric-value max-w-full truncate text-[20px] leading-none text-text-main sm:text-[22px]">{it.value}</span>
            <span className="absolute inset-x-0 bottom-0 h-[2px]" style={{ background: it.color }} />
          </button>
        );
      })}
    </div>
  );
}

StatTabs.propTypes = {
  items: PropTypes.arrayOf(
    PropTypes.shape({ key: PropTypes.string, label: PropTypes.string, value: PropTypes.node, color: PropTypes.string }),
  ).isRequired,
  active: PropTypes.any,
  onChange: PropTypes.func.isRequired,
  mode: PropTypes.oneOf(["single", "toggle"]),
  className: PropTypes.string,
};

/* ------------------------------------------------------------------------ */

/** Ranked rows with an amber share wash behind each row. rows: [{ key, label, value, sub?, icon? }] */
export function RankList({ rows, formatter = compactNumber, max: maxProp, empty = "Nothing to rank yet" }) {
  if (!rows.length) return <ChartEmpty height={180}>{empty}</ChartEmpty>;
  const max = maxProp ?? Math.max(...rows.map((r) => r.value), 1);
  return (
    <ol className="space-y-1.5">
      {rows.map((r, i) => (
        <li key={r.key} className="relative overflow-hidden rounded-[7px] border border-border px-2.5 py-2">
          <span
            aria-hidden="true"
            className={cn("absolute inset-y-0 left-0", i === 0 ? "bg-brand-500/18" : "bg-brand-500/8")}
            style={{ width: `${Math.max(2, (r.value / max) * 100)}%` }}
          />
          <div className="relative flex items-center gap-2.5">
            <span className="metric-value w-4 shrink-0 text-[11px] text-text-subtle">{i + 1}</span>
            {r.icon}
            <span className="min-w-0 flex-1 truncate text-[12.5px] text-text-main" title={r.label}>
              {r.label}
            </span>
            {r.sub && <span className="hidden shrink-0 text-[11px] text-text-subtle sm:inline">{r.sub}</span>}
            <span className="metric-value shrink-0 text-[12px] text-text-muted">{formatter(r.value)}</span>
          </div>
        </li>
      ))}
    </ol>
  );
}

RankList.propTypes = {
  rows: PropTypes.array.isRequired,
  formatter: PropTypes.func,
  max: PropTypes.number,
  empty: PropTypes.node,
};

/* ------------------------------------------------------------------------ */

export function Gauge({ pct, size = 180 }) {
  const ticks = 44;
  const r = 70;
  const cx = 90;
  const cy = 86;
  const filled = Math.round((Math.max(0, Math.min(100, pct)) / 100) * ticks);
  const color = (i) => {
    const t = i / (ticks - 1);
    if (t < 0.35) return CHART.teal;
    if (t < 0.7) return CHART.gold;
    return CHART.highlight;
  };
  return (
    <svg viewBox="0 0 180 96" width={size} height={(size * 96) / 180} aria-hidden="true">
      {Array.from({ length: ticks }, (_, i) => {
        const a = Math.PI - (i / (ticks - 1)) * Math.PI;
        return (
          <line
            key={i}
            x1={cx + Math.cos(a) * (r - 12)}
            y1={cy - Math.sin(a) * (r - 12)}
            x2={cx + Math.cos(a) * r}
            y2={cy - Math.sin(a) * r}
            stroke={i < filled ? color(i) : "var(--color-surface-3)"}
            strokeWidth={2}
            strokeLinecap="round"
          />
        );
      })}
    </svg>
  );
}

Gauge.propTypes = { pct: PropTypes.number.isRequired, size: PropTypes.number };

/** Columns of stacked square cells, filled proportionally (activity). data: [{ label, value }] */
export function ActivityGrid({ data, cells = 10, unit = "requests" }) {
  const max = Math.max(...data.map((b) => b.value || 0), 0);
  return (
    <div>
      <div className="flex gap-2">
        <div className="flex flex-col justify-between py-0.5 text-right text-[10.5px] text-text-subtle">
          {["100%", "75%", "50%", "25%", "0%"].map((l) => (
            <span key={l}>{l}</span>
          ))}
        </div>
        <div className="flex min-w-0 flex-1 gap-[3px]">
          {data.map((b, i) => {
            const lvl = max > 0 ? Math.round(((b.value || 0) / max) * cells) : 0;
            return (
              <div key={i} className="flex flex-1 flex-col-reverse gap-[3px]" title={`${b.label} · ${b.value || 0} ${unit}`}>
                {Array.from({ length: cells }, (_, c) => (
                  <span
                    key={c}
                    className={cn("aspect-square w-full rounded-[2px]", c < lvl ? "" : "bg-surface-2")}
                    style={c < lvl ? { background: `rgba(217,119,6,${0.45 + (c / cells) * 0.55})` } : undefined}
                  />
                ))}
              </div>
            );
          })}
        </div>
      </div>
      <div className="mt-2 flex justify-between pl-9 text-[11px] text-text-subtle">
        <span>{data[0]?.label}</span>
        <span>{data[data.length - 1]?.label}</span>
      </div>
    </div>
  );
}

ActivityGrid.propTypes = { data: PropTypes.array.isRequired, cells: PropTypes.number, unit: PropTypes.string };

/** Weekday × hour square heatmap. value(day, hour) → number. */
export function HeatGrid({ rows, cols = 24, value, rowLabel = (r) => r, unit = "requests" }) {
  let max = 0;
  rows.forEach((_, d) => {
    for (let h = 0; h < cols; h++) max = Math.max(max, value(d, h) || 0);
  });
  return (
    <div className="min-w-[520px] max-w-[980px]">
      <div className="grid gap-[3px]" style={{ gridTemplateColumns: `40px repeat(${cols}, minmax(0, 1fr))` }}>
        {rows.map((r, d) => (
          <div key={r} className="contents">
            <span className="flex items-center text-[11px] text-text-subtle">{rowLabel(r)}</span>
            {Array.from({ length: cols }, (_, h) => {
              const n = value(d, h) || 0;
              const t = max > 0 ? n / max : 0;
              return (
                <span
                  key={h}
                  title={`${r} ${String(h).padStart(2, "0")}:00 · ${n} ${unit}`}
                  className="h-4 rounded-[2px]"
                  style={{ background: n ? `rgba(217,119,6,${0.18 + t * 0.82})` : "var(--color-surface-2)" }}
                />
              );
            })}
          </div>
        ))}
        <span />
        {Array.from({ length: cols }, (_, h) => (
          <span key={h} className="pt-1 text-center text-[10px] text-text-subtle">
            {h % 3 === 0 ? String(h).padStart(2, "0") : ""}
          </span>
        ))}
      </div>
      <div className="mt-3 flex items-center justify-end gap-1.5 text-[11px] text-text-subtle">
        Less
        {[0.18, 0.4, 0.6, 0.8, 1].map((o) => (
          <span key={o} className="size-2.5 rounded-[2px]" style={{ background: `rgba(217,119,6,${o})` }} />
        ))}
        More
      </div>
    </div>
  );
}

HeatGrid.propTypes = {
  rows: PropTypes.array.isRequired,
  cols: PropTypes.number,
  value: PropTypes.func.isRequired,
  rowLabel: PropTypes.func,
  unit: PropTypes.string,
};

/** Tick-segmented progress (0–100). tone: "auto" picks teal/amber/rose by value. */
export function SegmentBar({ value, segments = 32, tone = "auto", className, decorative = false }) {
  const v = Math.max(0, Math.min(100, Number(value) || 0));
  const on = Math.round((v / 100) * segments);
  const color = tone !== "auto" ? tone : v > 70 ? CHART.teal : v >= 30 ? CHART.amber : CHART.rose;
  return (
    <div
      className={cn("flex h-3 items-stretch gap-[2px]", className)}
      {...(decorative
        ? { "aria-hidden": true }
        : { role: "meter", "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": Math.round(v) })}
    >
      {Array.from({ length: segments }, (_, i) => (
        <span key={i} className="flex-1 rounded-[1.5px]" style={{ background: i < on ? color : "var(--color-surface-3)", opacity: i < on ? 0.55 + (i / segments) * 0.45 : 1 }} />
      ))}
    </div>
  );
}

SegmentBar.propTypes = {
  value: PropTypes.number,
  segments: PropTypes.number,
  tone: PropTypes.string,
  className: PropTypes.string,
  decorative: PropTypes.bool,
};

/** Tiny inline share bar for table cells. */
export function ShareBar({ value, max, className }) {
  const pct = max > 0 ? Math.max(2, Math.min(100, (value / max) * 100)) : 0;
  return (
    <span className={cn("block h-1.5 w-20 overflow-hidden rounded-full bg-surface-3", className)} aria-hidden="true">
      <span className="block h-full rounded-full bg-brand-500" style={{ width: `${pct}%` }} />
    </span>
  );
}

ShareBar.propTypes = { value: PropTypes.number, max: PropTypes.number, className: PropTypes.string };
