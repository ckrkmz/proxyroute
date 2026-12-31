"use client";

import { useProviderNodeNames } from "@/shared/hooks/useProviderNodeNames";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import Link from "next/link";
import PropTypes from "prop-types";
import Sparkbars from "@/shared/components/Sparkbars";
import { StepChart, StatTabs, Gauge, ActivityGrid, ChartEmpty, CHART } from "@/shared/components/charts";
import SegmentedControl from "@/shared/components/SegmentedControl";
import Badge from "@/shared/components/Badge";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { cn } from "@/shared/utils/cn";
import { getCurrentLocale, translate, useTf } from "@/i18n/runtime";
import { compact, timeAgo, isOkStatus } from "./format";
import {
  awaitingPriceText, compareValues, costMetric, directionMetric, metricText, recentTokens,
  sumChartMetric, summaryMoney, tabParts, tokenMetric, totalsRow, unitCostMetric,
} from "../usage/components/usageCoverage";

const PERIODS = [
  { value: "today", label: "Today", export: "24h" },
  { value: "7d", label: "Last 7 days", export: "7d" },
  { value: "30d", label: "Last 30 days", export: "30d" },
  { value: "60d", label: "Last 60 days", export: "60d" },
];

const BANNER_KEY = "pr:overview-banner-dismissed";

const noopSubscribe = () => () => {};
function readBannerDismissed() {
  try {
    return localStorage.getItem(BANNER_KEY) === "1";
  } catch {
    return false;
  }
}

/* ----------------------------------------------------------------------------
 * Small building blocks
 * ------------------------------------------------------------------------- */

function Panel({ title, action, children, className, bodyClassName }) {
  return (
    <section className={cn("flex min-w-0 flex-col rounded-[10px] border border-border bg-surface", className)}>
      {(title || action) && (
        <header className="flex items-center justify-between gap-3 px-4 pt-3.5 pb-3">
          <h2 className="text-[15px] font-medium tracking-tight text-text-main">{title}</h2>
          {action}
        </header>
      )}
      <div className={cn("min-w-0 flex-1 px-4 pb-4", bodyClassName)}>{children}</div>
    </section>
  );
}

Panel.propTypes = {
  title: PropTypes.node,
  action: PropTypes.node,
  children: PropTypes.node,
  className: PropTypes.string,
  bodyClassName: PropTypes.string,
};

function IconButton({ href, icon, title }) {
  const cls =
    "flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors";
  return (
    <Link href={href} title={title} className={cls}>
      <span className="material-symbols-outlined text-[16px]">{icon}</span>
    </Link>
  );
}

IconButton.propTypes = { href: PropTypes.string, icon: PropTypes.string, title: PropTypes.string };

function ContextSelect({ icon, value, onChange, options }) {
  return (
    <label className="relative inline-flex h-8 items-center gap-2 rounded-[8px] border border-border bg-surface pl-2.5 pr-8 text-[13px] text-text-main hover:bg-surface-2 transition-colors">
      <span className="material-symbols-outlined text-[16px] text-text-muted">{icon}</span>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="absolute inset-0 cursor-pointer opacity-0"
        aria-label="Period"
      >
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <span className="pointer-events-none">{options.find((o) => o.value === value)?.label}</span>
      <span className="material-symbols-outlined pointer-events-none absolute right-2 text-[16px] text-text-subtle">
        expand_more
      </span>
    </label>
  );
}

ContextSelect.propTypes = {
  icon: PropTypes.string,
  value: PropTypes.string,
  onChange: PropTypes.func,
  options: PropTypes.array,
};

function LegendChip({ tone, children }) {
  return (
    <span className="inline-flex h-6 items-center gap-1.5 rounded-[6px] border border-border px-2 text-[11.5px] text-text-muted">
      <span className={cn("size-1.5 rounded-full", tone)} />
      {children}
    </span>
  );
}

LegendChip.propTypes = { tone: PropTypes.string, children: PropTypes.node };

/* ----------------------------------------------------------------------------
 * KPI tile
 * ------------------------------------------------------------------------- */

function KpiCard({ label, value, sub, series, labels, href, formatValue, pending, status, awaiting, unavailable, coverageCaption }) {
  const tf = useTf();
  const incomplete = series.some((metric) => metric.status);
  return (
    <div className="flex min-w-0 flex-col rounded-[10px] border border-border bg-surface p-3 sm:p-4">
      <div className="flex items-start justify-between gap-2">
        <span className="truncate text-[12.5px] text-text-main sm:text-[13px]">{label}</span>
        {href && (
          <Link href={href} className="text-text-subtle hover:text-text-main" title={tf("Open {label}", { label: translate(label) })}>
            <span className="material-symbols-outlined text-[16px]">north_east</span>
          </Link>
        )}
      </div>
      {pending ? (
        <div className="mt-3 skeleton h-[26px] w-28" />
      ) : (
        <div
          className={cn("metric-value mt-3 leading-none text-text-main", unavailable
            ? "text-[15px] [overflow-wrap:anywhere]"
            : "truncate text-[21px] sm:text-[26px]")}
          title={String(value)}
        >
          {value}
        </div>
      )}
      <div className="mt-1.5 text-[11px] text-text-subtle">
        {sub}
        {!pending && status && <div>{translate(status)}</div>}
        {!pending && awaiting && <div>{awaiting}</div>}
      </div>
      <Sparkbars
        className={cn("mt-4", incomplete && "[&_div:has(>.avg-flag)]:hidden")}
        data={series.map((metric) => metric.value ?? -1)}
        labels={labels.map((label, i) => series[i].status === "Partial"
          ? tf("{value} · {status}", { value: label, status: translate("Partial") })
          : label)}
        startLabel={labels?.[0]}
        endLabel={labels?.[labels.length - 1]}
        formatValue={(value) => value < 0
          ? translate(label === "Total Tokens" ? "Not measured" : "Unknown")
          : formatValue(value)}
      />
      {incomplete && coverageCaption && <p className="mt-1.5 text-[11px] text-text-subtle">{translate(coverageCaption)}</p>}
    </div>
  );
}

KpiCard.propTypes = {
  label: PropTypes.string,
  value: PropTypes.node,
  sub: PropTypes.node,
  series: PropTypes.arrayOf(PropTypes.object).isRequired,
  labels: PropTypes.arrayOf(PropTypes.string),
  href: PropTypes.string,
  formatValue: PropTypes.func,
  pending: PropTypes.bool,
  status: PropTypes.string,
  awaiting: PropTypes.string,
  unavailable: PropTypes.bool,
  coverageCaption: PropTypes.string,
};

/* ----------------------------------------------------------------------------
 * Tokens usage — stepped area chart with three switchable series
 * ------------------------------------------------------------------------- */

const SERIES = [
  { key: "output", label: "Output", color: CHART.gold, area: true },
  { key: "total", label: "Daily average", name: "Total", color: CHART.white },
  { key: "input", label: "Input", color: CHART.indigo },
];

function TokensUsage({ chart }) {
  const [hidden, setHidden] = useState({});
  const tf = useTf();
  const measurements = chart.map((b) => ({
    input: directionMetric(b, b.input, b.inputUnreported),
    output: directionMetric(b, b.output, b.outputUnreported),
    total: tokenMetric(b, b.tokens === undefined ? 0 : b.tokens),
  }));
  const incomplete = measurements.some((row) => SERIES.some(({ key }) => row[key].status));
  const rows = measurements.map((row, i) => ({
    label: chart[i].label, input: row.input.value, output: row.output.value, total: row.total.value,
  }));
  const visible = SERIES.filter((s) => !hidden[s.key]).map((s) => ({ ...s, name: s.name || s.label }));
  const hasData = rows.some((row, i) => SERIES.some(({ key }) =>
    row[key] > 0 || (incomplete && chart[i].requests > 0 && row[key] !== null)));
  const items = SERIES.map((s) => {
    const metric = sumChartMetric(chart, measurements.map((row) => row[s.key]));
    const average = s.key === "total" && !incomplete;
    if (average && rows.length) metric.value /= rows.length;
    const text = metricText(metric, compact, tf);
    const tab = tabParts(metric, compact);
    return {
      key: s.key,
      label: translate(s.key === "total" && !average ? s.name : s.label),
      value: (
        <span className="block whitespace-normal" title={text}>
          <span className={tab.className}>{tab.value}</span>
          {tab.status && <span className="mt-1 block text-[11px] leading-normal text-text-muted">{tab.status}</span>}
        </span>
      ),
      color: s.color,
    };
  });

  return (
    <Panel
      title="Tokens usage"
      className="lg:col-span-2"
      action={<IconButton href="/dashboard/usage?tab=analytics" icon="more_horiz" title="Analytics" />}
    >
      <StatTabs
        mode="toggle"
        items={items}
        active={hidden}
        onChange={(k) => setHidden((h) => ({ ...h, [k]: !h[k] }))}
      />
      <div className="mt-4">
        {hasData ? (
          <StepChart data={rows} series={visible} height={260} formatter={(v) => compact(v).replace(" ", "")} />
        ) : (
          <ChartEmpty height={260}>{translate(incomplete ? "Not measured" : "No token traffic in this period")}</ChartEmpty>
        )}
      </div>
      {incomplete && <p className="mt-2 text-[11px] text-text-muted">{translate("Charts include only known measurements.")}</p>}
    </Panel>
  );
}

TokensUsage.propTypes = { chart: PropTypes.array.isRequired };

/* ----------------------------------------------------------------------------
 * Gateway health gauge
 * ------------------------------------------------------------------------- */

function HealthCard({ recent, active, providers }) {
  const label = useProviderNodeNames();
  const tf = useTf();
  const total = recent.length;
  const ok = recent.filter((r) => isOkStatus(r.status)).length;
  const pct = total ? Math.round((ok / total) * 100) : 100;
  const failed = total - ok;
  const state = !total ? "Idle" : pct >= 95 ? "Healthy" : pct >= 75 ? "Caution!" : "Degraded";
  const stateTone = !total ? "text-text-muted" : pct >= 95 ? "text-success" : pct >= 75 ? "text-brand-400" : "text-rose-400";

  const failingProviders = [...new Set(recent.filter((r) => !isOkStatus(r.status)).map((r) => r.provider).filter(Boolean))];
  const drivers = failingProviders.length ? failingProviders : providers.slice(0, 3).map((p) => p.name);

  return (
    <Panel
      title="Gateway Health"
      action={<IconButton href="/dashboard/usage?tab=details" icon="more_horiz" title="Request details" />}
    >
      <div className="flex flex-col items-center pt-1">
        <div className="relative">
          <Gauge pct={pct} />
          <div className="absolute inset-x-0 bottom-0 text-center">
            <span className="metric-value text-[22px] text-brand-400">{total ? `${pct}%` : "—"}</span>
          </div>
        </div>
        <p className={cn("mt-1 text-[15px]", stateTone)}>{state}</p>
        <p className="mt-2 text-center text-[12px] leading-relaxed text-text-muted text-pretty">
          {total
            ? tf("Success rate is {rate}% across the last {total} requests. {failed} failed, {active} in flight right now.", { rate: pct, total, failed, active })
            : "No traffic recorded yet. Point a client at your endpoint to start collecting health data."}
        </p>
      </div>
      {drivers.length > 0 && (
        <div className="mt-4 border-t border-dashed border-border pt-3">
          <p className="mb-2 text-[12.5px] text-text-muted">{failingProviders.length ? "Driven by" : "Top providers"}</p>
          <div className="flex flex-wrap gap-1.5">
            {drivers.map((d) => (
              <span key={d} className="rounded-[5px] bg-brand-500/15 px-1.5 py-0.5 text-[11.5px] text-brand-300">
                {label(d)}
              </span>
            ))}
          </div>
        </div>
      )}
    </Panel>
  );
}

HealthCard.propTypes = { recent: PropTypes.array, active: PropTypes.number, providers: PropTypes.array };

/* ----------------------------------------------------------------------------
 * Activity heatmap (requests per bucket as stacked cells)
 * ------------------------------------------------------------------------- */

function ActivityCard({ chart }) {
  return (
    <Panel
      title="Activity"
      action={<IconButton href="/dashboard/usage" icon="more_horiz" title="Usage" />}
    >
      <ActivityGrid data={chart.map((b) => ({ label: b.label, value: b.requests || 0 }))} />
    </Panel>
  );
}

ActivityCard.propTypes = { chart: PropTypes.array };

/* ----------------------------------------------------------------------------
 * Recent requests — legend before the list
 * ------------------------------------------------------------------------- */

function RecentRequests({ recent }) {
  const tf = useTf();
  return (
    <Panel
      title="Recent requests"
      className="lg:col-span-2"
      action={<IconButton href="/dashboard/usage?tab=details" icon="more_horiz" title="All requests" />}
    >
      <div className="mb-2 flex flex-wrap gap-1.5">
        <LegendChip tone="bg-success">Succeeded</LegendChip>
        <LegendChip tone="bg-rose-500">Failed</LegendChip>
      </div>
      {recent.length === 0 ? (
        <p className="py-8 text-center text-[13px] text-text-subtle">No requests yet.</p>
      ) : (
        <ul className="divider-dashed">
          {recent.slice(0, 8).map((r, i) => {
            const ok = isOkStatus(r.status);
            const tokens = recentTokens(r);
            return (
              <li key={`${r.timestamp}-${i}`} className="flex items-center gap-3 py-2.5">
                <span className={cn("size-1.5 shrink-0 rounded-full", ok ? "bg-success" : "bg-rose-500")} />
                <span className="max-w-[25%] shrink-0 truncate rounded-[5px] border border-border bg-surface-2 px-1.5 py-px font-mono text-[11px] text-text-muted">
                  {r.provider || "—"}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-text-main" title={r.model}>
                  {r.model}
                </span>
                <span className="max-w-[50%] text-right text-[12px] text-text-muted">
                  {tokens.total !== null && (
                    <span className="metric-value">{tf("{count} tok", { count: compact(tokens.total) })}</span>
                  )}
                  {tokens.status && <span className="block">{translate(tokens.status)}</span>}
                  <span className={tokens.status ? "block" : undefined}>
                    {tokens.status ? timeAgo(r.timestamp) : ` · ${timeAgo(r.timestamp)}`}
                  </span>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </Panel>
  );
}

RecentRequests.propTypes = { recent: PropTypes.array };

/* ----------------------------------------------------------------------------
 * Top models + combos (fallback shown inline)
 * ------------------------------------------------------------------------- */

const TABLE_TABS = [
  { value: "top", label: "Top models" },
  { value: "cost", label: "Most expensive" },
  { value: "errors", label: "Recent errors" },
];

function SortHead({ label, field, sort, onSort, className }) {
  const active = sort.field === field;
  return (
    <th className={cn("px-3 py-2 text-left text-[12px] font-normal text-text-subtle", className)}>
      <button
        type="button"
        onClick={() => onSort(field)}
        className={cn("inline-flex items-center gap-0.5 hover:text-text-main", active && "text-text-main")}
      >
        {label}
        <span className="material-symbols-outlined text-[14px]">
          {active ? (sort.dir === "desc" ? "arrow_downward" : "arrow_upward") : "unfold_more"}
        </span>
      </button>
    </th>
  );
}

SortHead.propTypes = {
  label: PropTypes.string,
  field: PropTypes.string,
  sort: PropTypes.object,
  onSort: PropTypes.func,
  className: PropTypes.string,
};

function ModelsTable({ models, recent }) {
  const [tab, setTab] = useState("top");
  const [sort, setSort] = useState({ field: "requests", dir: "desc" });
  const onSort = (field) =>
    setSort((s) => ({ field, dir: s.field === field && s.dir === "desc" ? "asc" : "desc" }));

  const tf = useTf();
  const rows = useMemo(() => {
    const field = tab === "cost" ? "cost" : sort.field;
    const order = tab === "cost" ? "desc" : sort.dir;
    const value = (model) => {
      if (field === "tokens") return model.tokens.value;
      if (field === "cost") return model.cost.value;
      return model[field];
    };
    return [...models].sort((a, b) => compareValues(value(a), value(b), order)).slice(0, 8);
  }, [models, tab, sort]);
  const errors = recent.filter((r) => !isOkStatus(r.status)).slice(0, 8);

  return (
    <section className="flex min-w-0 flex-col rounded-[10px] border border-border bg-surface lg:col-span-2">
      <div className="flex items-end justify-between gap-3 px-4 pt-2">
        <SegmentedControl variant="underline" options={TABLE_TABS} value={tab} onChange={setTab} className="flex-1 border-b-0" />
        <div className="pb-2">
          <IconButton href="/dashboard/usage" icon="more_horiz" title="Usage" />
        </div>
      </div>
      <div className="border-t border-border px-3 pb-3 pt-2">
        {tab === "errors" ? (
          errors.length === 0 ? (
            <p className="py-8 text-center text-[13px] text-text-subtle">No failed requests in the recent window.</p>
          ) : (
            <ul className="divider-dashed px-1">
              {errors.map((r, i) => (
                <li key={`${r.timestamp}-${i}`} className="flex items-center gap-3 py-2.5">
                  <span className="flex size-6 items-center justify-center rounded-[6px] border border-border text-rose-400">
                    <span className="material-symbols-outlined text-[14px]">close</span>
                  </span>
                  <Badge mono variant="default" size="sm">{r.provider || "—"}</Badge>
                  <span className="min-w-0 flex-1 truncate text-[13px] text-text-main">{r.model}</span>
                  <Badge mono variant="error" size="sm">{String(r.status)}</Badge>
                  <span className="shrink-0 text-[12px] text-text-muted">{timeAgo(r.timestamp)}</span>
                </li>
              ))}
            </ul>
          )
        ) : rows.length === 0 ? (
          <p className="py-8 text-center text-[13px] text-text-subtle">No model usage in this period.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px] border-separate border-spacing-0">
              <thead>
                <tr className="[&>th:first-child]:rounded-l-[7px] [&>th:last-child]:rounded-r-[7px] [&>th]:bg-surface-2/60">
                  <th className="px-3 py-2 text-left text-[12px] font-normal text-text-subtle">Model</th>
                  <th className="px-3 py-2 text-left text-[12px] font-normal text-text-subtle">Provider</th>
                  <SortHead label="Requests" field="requests" sort={sort} onSort={onSort} />
                  <SortHead label="Tokens" field="tokens" sort={sort} onSort={onSort} />
                  <SortHead label="Cost" field="cost" sort={sort} onSort={onSort} />
                  <th className="px-3 py-2 text-left text-[12px] font-normal text-text-subtle">Share</th>
                  <th className="px-3 py-2 text-left text-[12px] font-normal text-text-subtle">Last used</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((m) => (
                  <tr key={m.key} className="group [&>td]:border-b [&>td]:border-dashed [&>td]:border-border hover:[&>td]:bg-surface-2/40">
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-2.5">
                        <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-border bg-surface-2">
                          <ProviderIcon
                            src={getProviderIconSrc(m.providerId)}
                            alt={m.provider}
                            size={16}
                            className="rounded object-contain"
                            fallbackText={String(m.provider || "?").slice(0, 2).toUpperCase()}
                          />
                        </span>
                        <span className="max-w-[260px] truncate text-[13px] text-text-main" title={m.model}>{m.model}</span>
                      </div>
                    </td>
                    <td className="px-3 py-2.5"><Badge mono variant="success" size="sm">{m.provider}</Badge></td>
                    <td className="metric-value px-3 py-2.5 text-[13px] text-text-main">{m.requests.toLocaleString("en-US")}</td>
                    <td className="metric-value px-3 py-2.5 text-[13px] text-text-muted">{metricText(m.tokens, compact, tf)}</td>
                    <td className="metric-value px-3 py-2.5 text-[13px] text-text-main">
                      {metricText(m.cost, summaryMoney, tf)}
                      {m.pendingCosts > 0 && <div className="text-[11px] text-text-muted">{awaitingPriceText(m, tf)}</div>}
                    </td>
                    <td className="px-3 py-2.5">
                      <span className="block h-1.5 w-24 overflow-hidden rounded-full bg-surface-3">
                        <span className="block h-full rounded-full bg-brand-500" style={{ width: `${m.share}%` }} />
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-[12.5px] text-text-muted" title={m.lastUsed || undefined}>
                      {m.lastUsed && Number.isFinite(Date.parse(m.lastUsed)) ? timeAgo(m.lastUsed) : m.lastUsed || "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}

ModelsTable.propTypes = { models: PropTypes.array, recent: PropTypes.array };

function Combos({ combos }) {
  return (
    <Panel title="Fallback chains" action={<IconButton href="/dashboard/combos" icon="north_east" title="Combos" />}>
      {combos.length === 0 ? (
        <div className="flex flex-col items-start gap-2 py-2">
          <p className="text-[13px] text-text-muted text-pretty">
            No combos yet. A combo answers &ldquo;what if it fails&rdquo; before it&rsquo;s asked.
          </p>
          <Link href="/dashboard/combos" className="text-[13px] text-brand-400 hover:text-brand-300">
            Create a combo →
          </Link>
        </div>
      ) : (
        <ul className="divider-dashed">
          {combos.slice(0, 5).map((c) => (
            <li key={c.id} className="py-2.5">
              <p className="mb-1.5 flex items-center gap-2 text-[13px] text-text-main">
                <span className="size-1.5 rounded-full bg-highlight" />
                {c.name}
              </p>
              <div className="flex flex-wrap items-center gap-1.5 pl-3.5 text-[12px]">
                {c.models.slice(0, 4).map((m, i) => (
                  <span key={`${m}-${i}`} className="inline-flex items-center gap-1.5">
                    {i > 0 && (
                      <span className="rounded-[5px] bg-brand-500/15 px-1.5 py-px text-[11px] text-brand-300">fallback</span>
                    )}
                    <span className="text-text-muted">{m.split("/").pop()}</span>
                  </span>
                ))}
                {c.models.length > 4 && <span className="text-text-subtle">+{c.models.length - 4}</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

Combos.propTypes = { combos: PropTypes.array };

/* ----------------------------------------------------------------------------
 * Page
 * ------------------------------------------------------------------------- */

export default function OverviewPageClient() {
  const tf = useTf();
  const [period, setPeriod] = useState("30d");
  const [stats, setStats] = useState(null);
  const [chart, setChart] = useState([]);
  const [combos, setCombos] = useState([]);
  const [loading, setLoading] = useState(true);
  const storedDismissed = useSyncExternalStore(noopSubscribe, readBannerDismissed, () => true);
  const [dismissed, setDismissed] = useState(false);
  const bannerOpen = !storedDismissed && !dismissed;

  useEffect(() => {
    fetch("/api/combos")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => setCombos(Array.isArray(d?.combos) ? d.combos : []))
      .catch(() => {});
  }, []);

  useEffect(() => {
    let alive = true;
    Promise.all([
      fetch(`/api/usage/stats?period=${period}`).then((r) => (r.ok ? r.json() : null)),
      fetch(`/api/usage/chart?period=${period}`).then((r) => (r.ok ? r.json() : [])),
    ])
      .then(([s, c]) => {
        if (!alive) return;
        setStats(s);
        setChart(Array.isArray(c) ? c : []);
      })
      .catch(() => {})
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [period]);

  // Live: merge in-flight + recent requests from the usage SSE stream.
  useEffect(() => {
    const es = new EventSource("/api/usage/stream");
    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        setStats((prev) => (prev ? { ...prev, activeRequests: data.activeRequests, recentRequests: data.recentRequests } : prev));
      } catch {
        /* ignore malformed frame */
      }
    };
    return () => es.close();
  }, []);

  const dismissBanner = () => {
    setDismissed(true);
    try {
      localStorage.setItem(BANNER_KEY, "1");
    } catch {
      /* storage blocked */
    }
  };

  const labels = chart.map((b) => b.label);
  const periodLabel = translate(PERIODS.find((p) => p.value === period)?.label)?.toLocaleLowerCase(getCurrentLocale());
  const totals = totalsRow(stats);
  const tokens = tokenMetric(totals);
  const cost = costMetric(totals);
  const unitCost = unitCostMetric(totals);
  const awaiting = awaitingPriceText(totals, tf);

  const topModels = useMemo(() => {
    const all = Object.values(stats?.byModel || {}).reduce((a, m) => a + (m.requests || 0), 0) || 1;
    const entries = Object.entries(stats?.byModel || {}).map(([key, m]) => ({
      key,
      model: m.rawModel || key,
      provider: m.provider,
      providerId: key.match(/\(([^)]+)\)$/)?.[1] || m.provider,
      requests: m.requests || 0,
      tokens: tokenMetric(m),
      cost: costMetric(m),
      pendingCosts: m.pendingCosts,
      lastUsed: m.lastUsed,
      share: Math.round(((m.requests || 0) / all) * 100),
    }));
    return entries.sort((a, b) => b.requests - a.requests);
  }, [stats]);

  const providers = useMemo(
    () =>
      Object.entries(stats?.byProvider || {})
        .map(([name, p]) => ({ name, requests: p.requests || 0 }))
        .sort((a, b) => b.requests - a.requests),
    [stats],
  );

  const exportPeriod = PERIODS.find((p) => p.value === period)?.export || "30d";

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Context bar — scope for every metric below */}
      <div className="flex flex-wrap items-center gap-2">
        <span className="inline-flex h-8 items-center gap-2 rounded-[8px] border border-border bg-surface px-2.5 text-[13px] text-text-main">
          <span className="flex size-[18px] items-center justify-center rounded-[5px] bg-brand-500 text-white">
            <span className="material-symbols-outlined text-[13px]">hub</span>
          </span>
          ProxyRoute
        </span>
        <ContextSelect
          icon="calendar_today"
          value={period}
          onChange={(p) => {
            if (p === period) return;
            setLoading(true);
            setPeriod(p);
          }}
          options={PERIODS}
        />
        <span className="inline-flex h-8 items-center gap-2 rounded-[8px] border border-border bg-surface px-2.5 text-[13px] text-text-muted">
          <span className="material-symbols-outlined text-[16px]">deployed_code</span>
          {providers.length} providers · {Object.keys(stats?.byModel || {}).length} models
        </span>
        {loading && (
          <span className="material-symbols-outlined animate-spin text-[16px] text-text-subtle">progress_activity</span>
        )}
        <a
          href={`/api/usage/export?period=${exportPeriod}&format=csv`}
          className="ml-auto inline-flex h-8 items-center gap-1.5 rounded-[8px] border border-border bg-surface px-2.5 text-[13px] text-text-main hover:bg-surface-2 transition-colors"
        >
          <span className="material-symbols-outlined text-[16px] text-text-muted">ios_share</span>
          Export
        </a>
      </div>

      {bannerOpen && (
        <div className="banner-amber flex flex-col gap-2 rounded-[10px] px-4 py-2.5 sm:flex-row sm:items-center">
          <p className="flex-1 text-[13px] text-text-muted">
            <span className="text-brand-400">Need help or want guidance?</span> Copy your endpoint and API key, then
            point any OpenAI-compatible client at it.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={dismissBanner}
              className="h-8 rounded-[8px] border border-border bg-surface/70 px-3 text-[13px] text-text-main hover:bg-surface-2"
            >
              Dismiss
            </button>
            <Link
              href="/dashboard/endpoint"
              className="flex h-8 items-center rounded-[8px] bg-brand-500 px-3 text-[13px] font-medium text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22)] hover:bg-brand-400"
            >
              Explore
            </Link>
          </div>
        </div>
      )}

      {/* KPI row */}
      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <KpiCard
          label="Total Requests"
          value={compact(totals.requests)}
          sub={periodLabel}
          series={chart.map((b) => ({ value: b.requests ?? 0 }))}
          labels={labels}
          href="/dashboard/usage"
          formatValue={compact}
          pending={!stats}
        />
        <KpiCard
          label="Total Tokens"
          value={tokens.value === null ? translate(tokens.status) : compact(tokens.value)}
          status={tokens.value === null ? null : tokens.status}
          unavailable={tokens.value === null}
          sub={periodLabel}
          series={chart.map((b) => tokenMetric(b, b.tokens === undefined ? 0 : b.tokens))}
          labels={labels}
          href="/dashboard/usage"
          formatValue={compact}
          pending={!stats}
        />
        <KpiCard
          label="Total Cost (Est.)"
          value={cost.value === null ? translate(cost.status) : summaryMoney(cost.value)}
          status={cost.value === null ? null : cost.status}
          unavailable={cost.value === null}
          coverageCaption="Charts include only known costs."
          awaiting={awaiting}
          sub={periodLabel}
          series={chart.map(costMetric)}
          labels={labels}
          href="/dashboard/usage"
          formatValue={summaryMoney}
          pending={!stats}
        />
        <KpiCard
          label="Cost per request"
          value={unitCost.value === null ? "—" : summaryMoney(unitCost.value)}
          status={unitCost.status}
          awaiting={awaiting}
          sub={periodLabel}
          series={chart.map(unitCostMetric)}
          labels={labels}
          href="/dashboard/quota"
          formatValue={summaryMoney}
          pending={!stats}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <TokensUsage chart={chart} />
        <HealthCard
          recent={stats?.recentRequests || []}
          active={Array.isArray(stats?.activeRequests) ? stats.activeRequests.length : 0}
          providers={providers}
        />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <RecentRequests recent={stats?.recentRequests || []} />
        <ActivityCard chart={chart} />
      </div>

      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <ModelsTable models={topModels} recent={stats?.recentRequests || []} />
        <Combos combos={combos} />
      </div>
    </div>
  );
}
