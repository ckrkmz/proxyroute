"use client";

import { useEffect, useId, useState } from "react";
import { getCurrentLocale, onLocaleChange, translate } from "@/i18n/runtime";
import { parseUsageRange } from "@/lib/usage/range.js";

import { Badge, Button, Card, Input, SegmentedControl, Select } from "@/shared/components";
import { ColumnChart, HeatGrid, ChartEmpty, ShareBar } from "@/shared/components/charts";

const PERIODS = [
  { value: "1h", label: "1h" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
  { value: "90d", label: "90d" },
  { value: "custom", label: "Custom range" },
  { value: "all", label: "All time" },
];

const dimensions = { provider: "Provider", model: "Model", apiKey: "API key", connection: "Connection" };
const metrics = { requests: "Requests", failed: "Failed", tokens: "Tokens", cost: "Estimated cost" };
const totals = {
  requests: "Requests",
  success: "Successful",
  failed: "Failed",
  inputTokens: "Input tokens",
  outputTokens: "Output tokens",
  splitCached: "Cached input",
  newInput: "New input",
  cacheShare: "Cache share",
  attempts: "Observed attempts",
  fallbacks: "Observed fallbacks",
  missingTariffs: "Requests without a tariff",
  reasoningTokens: "Reasoning tokens",
  usageUnreported: "Usage not reported",
  estimatedCost: "Estimated cost",
};
const totalColors = {
  inputTokens: "text-brand-500",
  outputTokens: "text-success",
  splitCached: "text-indigo-300",
  estimatedCost: "text-brand-500",
  failed: "text-danger",
};
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const fmt = (n, locale) => (n == null ? "—" : n.toLocaleString(locale, { maximumFractionDigits: 2 }));
const money = (v, locale) =>
  v.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: 6 });

function measuredValue(value, missing, requests) {
  if (requests && missing === requests) return translate("Unknown");
  return missing ? value + " · " + translate("Partial") : value;
}

export function analyticsValue(row, key, locale) {
  const value = row[key];
  if (key === "estimatedCost" || key === "cost") {
    return measuredValue(money(value, locale), row.unknownCosts, row.requests);
  }
  if (key === "attempts" || key === "fallbacks") {
    const count = key === "attempts" ? row.attemptSamples : row.fallbackSamples;
    return measuredValue(fmt(value, locale), row.requests - count, row.requests);
  }
  if (["inputTokens", "outputTokens", "tokens", "reasoningTokens"].includes(key)) {
    return measuredValue(fmt(value, locale), row.usageUnreported, row.requests);
  }
  if (["splitCached", "newInput", "cacheShare"].includes(key)) {
    if (value == null) return "—";
    const partial = row.splitInput < (row.inputTokens ?? row.measuredInput) || row.usageUnreported > 0;
    return fmt(value, locale) + (key === "cacheShare" ? "%" : "") + (partial ? " · " + translate("Partial") : "");
  }
  return fmt(value, locale);
}

function RangeControls({ query, setQuery }) {
  const [period, setPeriod] = useState("7d");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const id = useId();
  let custom = "";
  if (from && to) {
    const params = new URLSearchParams({ from: from + "Z", to: to + "Z" });
    try {
      parseUsageRange(params);
      custom = params.toString();
    } catch {
      /* Show inline validation. */
    }
  }
  function change(value) {
    setPeriod(value);
    setQuery(value === "custom" ? custom : "period=" + value);
  }
  return (
    <div className="flex min-w-0 max-w-full flex-wrap items-end gap-3">
      <fieldset className="min-w-0 max-w-full">
        <legend className="mb-1.5 text-[13px] font-medium">
          <span>Period</span>
          <span className="sr-only">: {PERIODS.find((option) => option.value === period).label}</span>
        </legend>
        <SegmentedControl
          size="sm"
          className="max-w-full"
          options={PERIODS}
          value={period}
          onChange={change}
        />
      </fieldset>
      {period === "custom" && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (custom) setQuery(custom);
          }}
        >
          {[
            [from, setFrom, "From (UTC)", "from"],
            [to, setTo, "To (UTC, exclusive)", "to"],
          ].map(([value, set, label, key]) => (
            <Input
              key={key}
              id={id + key}
              label={label}
              type="datetime-local"
              required
              value={value}
              onChange={(e) => {
                set(e.target.value);
                setQuery("");
              }}
            />
          ))}
          <Button type="submit" disabled={!custom || custom === query}>
            Apply
          </Button>
          {from && to && !custom && <span role="alert">End must follow start, within two years.</span>}
        </form>
      )}
    </div>
  );
}

function Breakdown({ title, rows, locale }) {
  const id = useId();
  const [filter, setFilter] = useState("");
  const [sort, setSort] = useState({ key: "requests", ascending: false });
  const cols = {
    name: title,
    requests: "Requests",
    tokens: "Tokens",
    ...(title === "Model" ? {
      splitCached: totals.splitCached, newInput: totals.newInput, cacheShare: totals.cacheShare,
      attempts: totals.attempts, fallbacks: totals.fallbacks, usageUnreported: totals.usageUnreported,
      missingTariffs: totals.missingTariffs,
    } : {}),
    cost: "Estimated cost",
    errorRate: "Error rate",
  };
  const valueColumns = Object.keys(cols).slice(2, -1);
  const label = (row) => row.name ?? (row.id || translate("Unknown"));
  const maxRequests = Math.max(1, ...rows.map((r) => r.requests || 0));
  const visible = rows
    .filter((r) =>
      [label(r), r.id, r.project].some((v) =>
        v?.toLocaleLowerCase(locale).includes(filter.toLocaleLowerCase(locale)),
      ),
    )
    .sort(
      (a, b) =>
        (sort.key === "name" ? label(a).localeCompare(label(b), locale) : a[sort.key] - b[sort.key]) *
        (sort.ascending ? 1 : -1),
    );
  return (
    <Card className="min-w-0" title={<span id={id}>{title}</span>}>
      <Input
        id={id + "search"}
        label="Search"
        type="search"
        className="mb-3"
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <div className="overflow-x-auto" role="region" aria-labelledby={id} tabIndex={0}>
        <table className="w-full min-w-max text-left text-[13px] tabular-nums">
          <caption className="sr-only">{title}</caption>
            <thead className="border-b border-border bg-bg-alt text-[12px] font-medium text-text-subtle">
            <tr>
              {Object.entries(cols).map(([key, text]) => (
                <th
                  scope="col"
                  key={key}
                  className="pr-3"
                  aria-sort={
                    sort.key === key ? (sort.ascending ? "ascending" : "descending") : undefined
                  }
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="px-1"
                    onClick={() =>
                      setSort({ key, ascending: sort.key === key ? !sort.ascending : key === "name" })
                    }
                  >
                    <span>{text}</span>
                    {sort.key === key && <span aria-hidden="true">{sort.ascending ? " ↑" : " ↓"}</span>}
                  </Button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-border/50">
            {visible.map((r, i) => (
              <tr key={r.id || i} className="transition-colors hover:bg-surface-2/50">
                <th scope="row" className="py-2 pr-3 font-normal">
                  <span data-i18n-skip>{label(r)}</span>
                  {r.project && (
                    <div>
                      <Badge variant="primary" size="sm">
                        <span data-i18n-skip>{r.project}</span>
                      </Badge>
                    </div>
                  )}
                  {r.id && (
                    <small className="block text-text-muted" data-i18n-skip>
                      {r.id}
                    </small>
                  )}
                </th>
                <td className="py-2 pr-3">
                  <span className="flex items-center gap-2.5">
                    <span className="metric-value min-w-[3.5ch]">{fmt(r.requests, locale)}</span>
                    <ShareBar value={r.requests} max={maxRequests} className="hidden w-16 sm:block" />
                  </span>
                </td>
                {valueColumns.map(key => (
                  <td key={key} className="metric-value pr-3">{analyticsValue(r, key, locale)}</td>
                ))}
                <td className="pr-3">
                  <span
                    className={`rounded-[5px] px-1.5 py-0.5 font-mono text-[11.5px] ${
                      r.errorRate >= 0.05
                        ? "bg-rose-500/15 text-rose-300"
                        : r.errorRate >= 0.01
                          ? "bg-amber-500/15 text-amber-300"
                          : "bg-emerald-500/12 text-emerald-300"
                    }`}
                  >
                    {fmt(r.errorRate * 100, locale)}%
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!visible.length && <p className="py-2 text-text-muted">No matching rows</p>}
      </div>
    </Card>
  );
}

function Activity({ data, locale }) {
  const [metric, setMetric] = useState("requests");
  const id = useId();
  const dateFormat = new Intl.DateTimeFormat(locale, {
    timeZone: "UTC",
    month: "short",
    day: "numeric",
    ...(data.range.bucketSeconds < 86400 && { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  });
  // A numeric UTC axis preserves gaps between occupied buckets.
  const series = data.timeSeries
    .map((row) => ({ ...row, time: Date.parse(row.timestamp) }))
    .filter((row) => Number.isFinite(row.time))
    .filter(row => (metric !== "cost" || row.unknownCosts < row.requests)
      && (metric !== "tokens" || row.usageUnreported < row.requests));
  const counts = new Map(data.heatmap.map((r) => [r.day * 24 + r.hour, r.requests]));
  const max = Math.max(1, ...counts.values());
  return (
    <>
      <Card
        className="min-w-0"
        title="Activity over time (UTC)"
        action={
          <Select
            value={metric}
            aria-label={translate("Chart metric")}
            placeholder=""
            selectClassName="h-9 py-1! [&>option:first-child]:hidden"
            onChange={(e) => setMetric(e.target.value)}
            options={Object.entries(metrics).map(([value, label]) => ({ value, label }))}
          />
        }
      >
        {series.length ? (
          <ColumnChart
            data={series}
            dataKey={metric}
            xKey="time"
            name={translate(metrics[metric])}
            height={240}
            formatter={(v) => fmt(v, locale)}
            labelFormatter={(v) => dateFormat.format(new Date(v))}
            xAxisProps={{
              type: "number",
              scale: "utc",
              domain: ["dataMin", "dataMax"],
              tickFormatter: (v) => dateFormat.format(new Date(v)),
              minTickGap: 24,
            }}
          />
        ) : (
          <ChartEmpty height={240}>No data for this period</ChartEmpty>
        )}
      </Card>
      <Card className="min-w-0" title={<span id={id}>Hourly activity (UTC)</span>}>
        <div role="region" aria-labelledby={id} tabIndex={0} className="overflow-x-auto">
          <div aria-hidden="true">
            <HeatGrid
              rows={days}
              rowLabel={(d) => translate(d).slice(0, 3)}
              value={(d, h) => counts.get(d * 24 + h) || 0}
            />
          </div>
          <table className="sr-only">
            <caption className="sr-only">Requests by weekday and hour</caption>
            <thead>
              <tr>
                <th scope="col">Day</th>
                {Array.from({ length: 24 }, (_, h) => (
                  <th key={h} scope="col">
                    {String(h).padStart(2, "0")}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {days.map((day, d) => (
                <tr key={day}>
                  <th className="pr-2 text-left" scope="row">
                    {day}
                  </th>
                  {Array.from({ length: 24 }, (_, h) => {
                    const n = counts.get(d * 24 + h) || 0;
                    return (
                      <td
                        key={h}
                        className="min-w-6 rounded p-1"
                        style={{
                          backgroundColor: n
                            ? `color-mix(in srgb, var(--color-primary) ${10 + (50 * n) / max}%, transparent)`
                            : undefined,
                        }}
                      >
                        {n}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>
    </>
  );
}

export default function Analytics() {
  const projectInput = useId();
  const [rangeQuery, setQuery] = useState("period=7d");
  const [project, setProject] = useState("");
  const query = rangeQuery && rangeQuery + (project ? "&" + new URLSearchParams({ project }) : "");
  const [result, setResult] = useState(null);
  const [locale, setLocale] = useState(getCurrentLocale);
  useEffect(() => onLocaleChange(() => setLocale(getCurrentLocale())), []);
  useEffect(() => {
    if (!query) return;
    const controller = new AbortController();
    fetch("/api/usage/analytics?" + query, { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then((data) => {
        if (!controller.signal.aborted) setResult({ query, data });
      })
      .catch(() => {
        if (!controller.signal.aborted) setResult({ query, error: true });
      });
    return () => controller.abort();
  }, [query]);
  const current = query && result?.query === query ? result : null;
  const data = current?.data;
  const summary = { ...data?.totals, ...data?.measurements };
  const download =
    data &&
    new URLSearchParams(
      data.range.from ? { from: data.range.from, to: data.range.to } : { period: "all" },
    );
  if (download && project) download.set("project", project);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <Card className="flex min-w-0 flex-wrap items-end justify-between gap-4">
        <RangeControls query={rangeQuery} setQuery={setQuery} />
        <search className="min-w-0 max-w-full">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setProject(new FormData(e.currentTarget).get("project").trim());
            }}
            className="flex flex-wrap items-end gap-2"
          >
            <Input
              id={projectInput}
              label="Project"
              name="project"
              maxLength={120}
              placeholder="All projects"
              type="search"
            />
            <Button type="submit">Apply</Button>
          </form>
        </search>
        {data &&
          (data.totals.requests > 1000000 ? (
            <p>Export limit: one million rows. Select a shorter range.</p>
          ) : (
            <div className="flex flex-wrap gap-2">
              {["csv", "json"].map((f) => (
                <a
                  download
                  key={f}
                  className="inline-flex h-8 items-center justify-center rounded-[8px] border border-border bg-surface px-3 text-[13px] font-medium text-text-main transition-colors hover:border-brand-500/40 hover:bg-surface-2"
                  href={`/api/usage/export?format=${f}&${download}`}
                >
                  {f === "csv" ? "Download CSV" : "Download JSON"}
                </a>
              ))}
            </div>
          ))}
      </Card>
      {query && !current && <p role="status">Loading analytics…</p>}
      {current?.error && <p role="alert">Could not load analytics.</p>}
      {data && (
        <>
          <p className="text-[13px] text-text-muted">
            API costs use recorded rates in USD. Codex reports subscription quotas separately in Quota Tracker.
          </p>
          <p className="text-[13px] text-text-muted">
            Input includes cached tokens. Output includes reasoning. Cache share uses only requests with a measured split.
          </p>
          <p className="text-[13px] text-text-muted">
            One request can have several attempts. Partial values and charts include only known measurements. A dash means no measurement.
          </p>
          <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 md:grid-cols-3 lg:grid-cols-5">
            {Object.entries(totals).map(([key, label]) => {
              const value = analyticsValue(summary, key, locale);
              return (
                <Card
                  key={key}
                  className="flex min-w-0 flex-col items-center gap-1 px-3 py-3 text-center sm:px-4"
                >
                  <dt className="text-[12px] font-medium text-text-muted sm:text-[13px]">{label}</dt>
                  <dd
                    className={`metric-value w-full truncate text-[15px] font-medium tabular-nums xl:text-[18px] ${totalColors[key] || ""}`}
                    title={value}
                  >
                    {value}
                  </dd>
                </Card>
              );
            })}
          </dl>
          <Card title="Measured latency (ms)">
            <dl className="mt-2 grid grid-cols-4 gap-2">
              {Object.entries(data.latencyMs).map(([k, v]) => (
                <div key={k}>
                  <dt>{k === "avg" ? "Average" : k}</dt>
                  <dd className="metric-value font-medium">{fmt(v, locale)}</dd>
                </div>
              ))}
            </dl>
          </Card>
          <Activity data={data} locale={locale} />
          <h3 className="font-medium">Top 20 by requests</h3>
          <div className="grid gap-4 xl:grid-cols-2">
            {Object.entries(dimensions).map(([k, v]) => (
              <Breakdown key={k} title={v} rows={data.breakdowns[k]} locale={locale} />
            ))}
          </div>
          <Card title="Connections with most errors">
            {data.errorConnections.length ? (
              <ol className="divide-y divide-border/50">
                {data.errorConnections.map((r, i) => (
                  <li key={i} className="py-2 text-[13px]">
                    <b>{r.name ?? translate("Unknown")}</b> · {fmt(r.failed, locale)}
                    <small className="block">
                      {Object.entries(r.categories)
                        .map(([k, v]) => k + ": " + v)
                        .join(" · ")}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p>No data for this period</p>
            )}
          </Card>
          <Card title="Recorded tariffs">
            {data.tariffs.length ? (
              <ul className="divide-y divide-border/50">
                {data.tariffs.map((r, i) => (
                  <li key={i} className="py-2 text-[13px]">
                    <Badge size="sm">{r.source === "user" ? "User rate" : "Default rate"}</Badge>
                    {" · "}
                    {r.updatedAt || r.version}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No tariff recorded</p>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
