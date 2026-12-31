"use client";

import { useEffect, useId, useState } from "react";
import { getCurrentLocale, onLocaleChange, translate, useTf } from "@/i18n/runtime";
import { costMoney, date, sourceNames, versionLabel } from "../../pricing/format";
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
const metrics = { requests: "Requests", failed: "Failed", tokens: "Tokens", cost: "Known cost" };
const totals = {
  requests: "Requests",
  estimatedCost: "Known cost",
  pendingCosts: "Requests awaiting a price",
  usageUnreported: "Missing measurements",
  inputTokens: "Input tokens",
  outputTokens: "Output tokens",
};
const tokenLabels = {
  newInput: "New input",
  splitCached: "Cache read",
  splitWritten: "Cache write total",
  cacheWritten1h: "Of which 1-hour writes",
  reasoningTokens: "Of which reasoning",
  cacheShare: "Cache share",
};
const requestLabels = {
  success: "Successful",
  failed: "Failed",
  partialUsage: "Partially measured requests",
  attempts: "Observed attempts",
  fallbacks: "Observed fallbacks",
  missingTariffs: "Requests without a tariff",
  unknownCosts: "Requests with unknown cost",
};
const errorLabels = {
  auth_invalid: "Invalid credentials",
  auth_expired: "Authentication expired",
  rate_limited: "Rate limit reached",
  quota_exhausted: "Quota exhausted",
  upstream_error: "Provider error",
  timeout: "Request timed out",
  network: "Network error",
  bad_request: "Invalid request",
};
const latencyLabels = { avg: "Average", p50: "50th percentile", p95: "95th percentile", p99: "99th percentile" };
const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const fmt = (n, locale) => (n == null ? "—" : n.toLocaleString(locale, { maximumFractionDigits: 2 }));
const missingAll = (missing, requests) => requests === 0 || (requests > 0 && missing >= requests);
const markPartial = (value, partial) => partial ? value + " · " + translate("Partial") : value;

function measuredValue(value, missing, requests) {
  return missingAll(missing, requests) ? translate("Unknown") : markPartial(value, missing > 0);
}

const splitKeys = ["newInput", "splitCached", "splitWritten", "cacheShare", "cacheWritten1h"];
const tokenKeys = ["inputTokens", "outputTokens", "tokens", "reasoningTokens"];
const knownInput = row => row.inputTokens ?? row.measuredInput;
const incompleteSplit = row => row.splitInput != null && knownInput(row) != null && row.splitInput < knownInput(row);
const incompleteUsage = row => row.usageUnreported > 0 || row.partialUsage > 0;

function unreported(row, key) {
  switch (key) {
    case "cost":
    case "estimatedCost":
      return row.unknownCosts ?? 0;
    case "inputTokens":
      return Math.max(row.inputUnreported ?? 0, row.usageUnreported ?? 0);
    case "outputTokens":
      return Math.max(row.outputUnreported ?? 0, row.usageUnreported ?? 0);
    case "tokens":
    case "reasoningTokens":
      return row.usageUnreported ?? 0;
    default:
      return 0;
  }
}

export function analyticsValue(row, key, locale) {
  const value = row[key];
  if (key === "estimatedCost" || key === "cost") {
    return value == null ? translate("Unknown") : measuredValue(costMoney(value, locale), unreported(row, key), row.requests);
  }
  if ([...splitKeys, ...tokenKeys, "attempts", "fallbacks"].includes(key)) {
    if (row.requests === 0) return translate("Not measured");
    if (value == null) {
      if ((key === "attempts" && row.attemptSamples === 0) || (key === "fallbacks" && row.fallbackSamples === 0)) return translate("Unknown");
      return translate("Not measured");
    }
  }
  if (key === "attempts" || key === "fallbacks") {
    const count = key === "attempts" ? row.attemptSamples : row.fallbackSamples;
    return measuredValue(fmt(value, locale), row.requests - count, row.requests);
  }
  if (tokenKeys.includes(key)) {
    const missing = unreported(row, key);
    if (missingAll(missing, row.requests)) return translate("Unknown");
    const partial = key === "inputTokens" || key === "outputTokens" ? missing > 0 : incompleteUsage(row);
    return markPartial(fmt(value, locale), partial);
  }
  if (splitKeys.includes(key)) {
    const formatted = key === "cacheShare"
      ? (value / 100).toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 })
      : fmt(value, locale);
    return markPartial(formatted, incompleteSplit(row) || incompleteUsage(row));
  }
  return fmt(value, locale);
}

function DetailCard({ title, children }) {
  return (
    <Card className="min-w-0">
      <details className="space-y-3">
        <summary className="focus-ring cursor-pointer rounded text-[15px] font-medium">{title}</summary>
        {children}
      </details>
    </Card>
  );
}

function MetricLine({ label, metric, row, locale, children }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1">
      <dt className="text-text-muted">{label}</dt>
      <dd className="metric-value">{analyticsValue(row, metric, locale)}</dd>
      {children && <dd className="col-span-2">{children}</dd>}
    </div>
  );
}

function MeasurementDetails({ summary, locale }) {
  const tf = useTf();
  const metric = (key, label, children) => <MetricLine label={label} metric={key} row={summary} locale={locale}>{children}</MetricLine>;
  return (
    <>
      <DetailCard title="Token details">
        <dl className="space-y-2 text-[13px]">
          {metric("inputTokens", totals.inputTokens,
            <dl className="space-y-1 border-l border-border pl-3">
              {metric("newInput", tokenLabels.newInput)}
              {metric("splitCached", tokenLabels.splitCached)}
              {metric("splitWritten", tokenLabels.splitWritten,
                <dl className="border-l border-border pl-3">
                  {metric("cacheWritten1h", tokenLabels.cacheWritten1h)}
                </dl>)}
            </dl>)}
          {metric("outputTokens", totals.outputTokens,
            <dl className="border-l border-border pl-3">
              {metric("reasoningTokens", tokenLabels.reasoningTokens)}
            </dl>)}
          {metric("cacheShare", tokenLabels.cacheShare)}
        </dl>
        {incompleteSplit(summary) && (
          <p className="text-[13px] text-text-muted">{tf("The split covers {split} of {total} input tokens.", { split: fmt(summary.splitInput, locale), total: fmt(knownInput(summary), locale) })}</p>
        )}
        <p className="text-[13px] text-text-muted">Cache share uses only requests with a measured split.</p>
      </DetailCard>
      <DetailCard title="Request details">
        <dl className="space-y-1 text-[13px]">
          {Object.entries(requestLabels).filter(([key]) => key !== "partialUsage" || summary.partialUsage !== undefined).map(([key, label]) => (
            <MetricLine key={key} label={label} metric={key} row={summary} locale={locale} />
          ))}
        </dl>
        <p className="text-[13px] text-text-muted">One request can have several attempts.</p>
      </DetailCard>
    </>
  );
}

function RangeControls({ query, setQuery }) {
  const tf = useTf();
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
          {tf("Period: {period}", { period: translate(PERIODS.find(option => option.value === period).label) })}
        </legend>
        <SegmentedControl
          size="sm"
          className="max-w-full flex-wrap overflow-visible [&>button:focus-visible]:outline-2 [&>button:focus-visible]:outline-offset-2 [&>button:focus-visible]:outline-primary"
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
      splitCached: tokenLabels.splitCached, newInput: tokenLabels.newInput,
      splitWritten: tokenLabels.splitWritten, cacheWritten1h: tokenLabels.cacheWritten1h,
      ...(rows.some(row => Object.hasOwn(row, "reasoningTokens")) && { reasoningTokens: tokenLabels.reasoningTokens }),
      cacheShare: tokenLabels.cacheShare, attempts: requestLabels.attempts, fallbacks: requestLabels.fallbacks,
      usageUnreported: totals.usageUnreported, missingTariffs: requestLabels.missingTariffs, pendingCosts: totals.pendingCosts,
    } : {}),
    cost: "Known cost",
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
    .sort((a, b) => {
      const { key, ascending } = sort;
      const direction = ascending ? 1 : -1;
      if (key === "name") return direction * label(a).localeCompare(label(b), locale);
      const sortable = row =>
        (key === "cost" || tokenKeys.includes(key)) && missingAll(unreported(row, key), row.requests)
          ? null : row[key];
      const first = sortable(a);
      const second = sortable(b);
      if (first == null || second == null) return Number(first == null) - Number(second == null);
      return direction * (first - second);
    });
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
                        ? "bg-rose-500/15 text-rose-700 dark:text-rose-300"
                        : r.errorRate >= 0.01
                          ? "bg-amber-500/15 text-amber-700 dark:text-amber-300"
                          : "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    }`}
                  >
                    {r.errorRate == null ? "—" : fmt(r.errorRate * 100, locale) + "%"}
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
    .filter(row => Number.isFinite(row[metric])
      && ((metric !== "cost" && metric !== "tokens") || !missingAll(unreported(row, metric), row.requests)));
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
            formatter={(v) => metric === "cost" ? costMoney(v, locale) : fmt(v, locale)}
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
        {(metric === "tokens" || metric === "cost") && (
          <p className="text-[13px] text-text-muted">Charts include only known measurements.</p>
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
  const [retry, setRetry] = useState(0);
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
  }, [query, retry]);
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
      {current?.error && (
        <Card className="flex flex-wrap items-center gap-3">
          <p role="alert">Could not load analytics.</p>
          <Button variant="secondary" onClick={() => { setResult(null); setRetry(retry + 1); }}>Try again</Button>
        </Card>
      )}
      {data && (
        <>
          <p className="text-[13px] text-text-muted">
            Known cost uses the rates recorded at the time. Subscription usage is shown at API-equivalent rates. These estimates do not represent actual charges.
          </p>
          <dl className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 md:grid-cols-3 lg:grid-cols-3 xl:grid-cols-6">
            {Object.entries(totals).map(([key, label]) => {
              const value = analyticsValue(summary, key, locale);
              return (
                <Card
                  key={key}
                  className="flex min-w-0 flex-col items-center gap-1 px-3 py-3 text-center sm:px-4"
                >
                  <dt className="text-[12px] font-medium text-text-muted sm:text-[13px]">{label}</dt>
                  <dd
                    className={`metric-value w-full wrap-anywhere text-[15px] font-medium tabular-nums xl:text-[18px]`}
                    title={value}
                  >
                    {value}
                  </dd>
                </Card>
              );
            })}
          </dl>
          <MeasurementDetails summary={summary} locale={locale} />
          <DetailCard title="Activity and latency">
            <Card title="Measured latency (ms)">
              <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-4">
                {Object.entries(data.latencyMs).map(([k, v]) => (
                  <div key={k}>
                    <dt>{latencyLabels[k]}</dt>
                    <dd className="metric-value font-medium">{fmt(v, locale)}</dd>
                  </div>
                ))}
              </dl>
            </Card>
            <Activity data={data} locale={locale} />
          </DetailCard>
          <DetailCard title="Top 20 by requests">
            <div className="grid min-w-0 gap-4 xl:grid-cols-2">
              {Object.entries(dimensions).map(([k, v]) => (
                <Breakdown key={k} title={v} rows={data.breakdowns[k]} locale={locale} />
              ))}
            </div>
          </DetailCard>
          <DetailCard title="Connections with most errors">
            {data.errorConnections.length ? (
              <ol className="divide-y divide-border/50">
                {data.errorConnections.map((r, i) => (
                  <li key={i} className="py-2 text-[13px]">
                    <b data-i18n-skip={r.name ? true : undefined}>{r.name ?? "Unknown"}</b> · {fmt(r.failed, locale)}
                    <small className="block">
                      {Object.entries(r.categories).map(([k, v]) => (
                        <span key={k} className="mr-2 inline-flex gap-1"><span>{errorLabels[k] ?? "Unknown"}</span><span>{fmt(v, locale)}</span></span>
                      ))}
                    </small>
                  </li>
                ))}
              </ol>
            ) : (
              <p>No data for this period</p>
            )}
          </DetailCard>
          <DetailCard title="Recorded tariffs">
            {data.tariffs.length ? (
              <ul className="divide-y divide-border/50">
                {data.tariffs.map((r, i) => (
                  <li key={i} className="flex flex-wrap items-center gap-2 py-2 text-[13px]">
                    <Badge size="sm">{sourceNames[r.source] ?? "Unknown source"}</Badge>
                    {r.version != null && <span className="inline-flex gap-1"><span>Version</span><span>{versionLabel(r.version, locale)}</span></span>}
                    {r.updatedAt && <time dateTime={r.updatedAt}>{date(r.updatedAt, locale)}</time>}
                  </li>
                ))}
              </ul>
            ) : (
              <p>No tariff recorded</p>
            )}
          </DetailCard>
        </>
      )}
    </div>
  );
}
