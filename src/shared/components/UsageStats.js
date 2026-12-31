"use client";

import { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import Badge from "./Badge";
import Card from "./Card";
import OverviewCards from "@/app/(dashboard)/dashboard/usage/components/OverviewCards";
import UsageTable, { fmt, fmtTime } from "@/app/(dashboard)/dashboard/usage/components/UsageTable";
import { fmtCompactTokens } from "@/app/(dashboard)/dashboard/usage/components/tokenDisplay";
import dynamic from "next/dynamic";
import { translate, useTf } from "@/i18n/runtime";
import {
  addCoverage, cachedMetric, compareValues, costMetric, directionMetric, readCoverage, recentTokens, sharesComplete, tokenMetric, totalsRow,
} from "@/app/(dashboard)/dashboard/usage/components/usageCoverage";
// Live route map uses browser EventSource and SVG animation.
const LiveRoutes = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/live-routes/LiveRoutes"), { ssr: false });
const UsageChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/UsageChart"), { ssr: false });
const ProviderBarChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart"), { ssr: false });
const TopModelsChart = dynamic(() => import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart"), { ssr: false });

function timeAgo(timestamp) {
  const diff = Math.floor((Date.now() - new Date(timestamp)) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// Auto-update time display every second without re-rendering parent
function TimeAgo({ timestamp }) {
  const [, setTick] = useState(0);
  
  useEffect(() => {
    const timer = setInterval(() => setTick(t => t + 1), 1000);
    return () => clearInterval(timer);
  }, []);
  
  return <>{timeAgo(timestamp)}</>;
}

/** Input vs output share as one thin bar: amber = in, white = out. */
function TokenSplit({ input, output }) {
  const total = input + output;
  const inPct = total ? (input / total) * 100 : 0;
  return (
    <span className="flex h-1 w-14 shrink-0 overflow-hidden rounded-full bg-surface-3" aria-hidden="true">
      <span className="h-full bg-brand-500" style={{ width: `${inPct}%` }} />
      <span className="h-full bg-text-main/80" style={{ width: `${total ? 100 - inPct : 0}%` }} />
    </span>
  );
}

/**
 * Compact live feed of the latest requests. Sits beside the usage chart and
 * scrolls inside its own column instead of taking a full-width table row.
 */
function RecentRequests({ requests = [] }) {
  const tf = useTf();
  const failed = requests.filter((r) => r.status && r.status !== "ok" && r.status !== "success").length;
  return (
    <section className="flex h-full min-h-[360px] min-w-0 flex-col overflow-hidden rounded-[10px] border border-border bg-surface">
      <header className="flex items-center justify-between gap-2 px-4 pt-3.5 pb-2.5">
        <div className="flex items-center gap-2">
          <h3 className="text-[15px] font-medium tracking-tight text-text-main">Recent requests</h3>
          <span className="inline-flex items-center gap-1 rounded-[5px] border border-border px-1.5 py-px text-[10.5px] text-text-subtle">
            <i className="size-1.5 animate-pulse rounded-full bg-brand-500" />
            Live
          </span>
        </div>
        <span className="font-mono text-[11px] text-text-subtle">{requests.length}</span>
      </header>
      <div className="flex flex-wrap items-center gap-1.5 px-4 pb-2">
        <span className="inline-flex h-6 items-center gap-1.5 rounded-[6px] border border-border px-2 text-[11.5px] text-text-muted">
          <i className="size-1.5 rounded-full bg-success" /> Succeeded
        </span>
        <span className="inline-flex h-6 items-center gap-1.5 rounded-[6px] border border-border px-2 text-[11.5px] text-text-muted">
          <i className="size-1.5 rounded-full bg-danger" /> Failed{failed ? <span className="font-mono text-rose-300">{failed}</span> : null}
        </span>
        <span className="ml-auto inline-flex items-center gap-1.5 text-[11px] text-text-subtle">
          <i className="h-1 w-2.5 rounded-full bg-brand-500" /> in
          <i className="ml-1 h-1 w-2.5 rounded-full bg-text-main/80" /> out
        </span>
      </div>

      {!requests.length ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-2 border-t border-dashed border-border text-[12.5px] text-text-subtle">
          <span className="material-symbols-outlined text-[20px]">inbox</span>
          No requests yet
        </div>
      ) : (
        <ul className="divider-dashed min-h-0 flex-1 overflow-y-auto border-t border-border px-4">
          {requests.map((r, i) => {
            const ok = !r.status || r.status === "ok" || r.status === "success";
            const tokens = recentTokens(r);
            const tokenLabel = (value) => value === null ? translate("Not measured") : fmtCompactTokens(value);
            return (
              <li key={i} className="flex items-center gap-2.5 py-2">
                <span className={`size-1.5 shrink-0 rounded-full ${ok ? "bg-success" : "bg-danger"}`} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1.5">
                    {r.provider && (
                      <span className="max-w-[45%] shrink-0 truncate rounded-[4px] border border-border bg-surface-2 px-1 py-px font-mono text-[10px] text-text-subtle">
                        {r.provider}
                      </span>
                    )}
                    <span className="truncate font-mono text-[12px] text-text-main" title={r.model}>{r.model}</span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[10.5px] text-text-subtle">
                    {tokens.split && <TokenSplit input={tokens.input} output={tokens.output} />}
                    {tokens.total !== null && (
                      <span>{tf("{input} → {output}", { input: tokenLabel(tokens.input), output: tokenLabel(tokens.output) })}</span>
                    )}
                    {tokens.status && <span>{translate(tokens.status)}</span>}
                  </div>
                </div>
                <span className="shrink-0 whitespace-nowrap text-[11px] text-text-subtle">
                  <TimeAgo timestamp={r.timestamp} />
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

const metricSort = {
  promptTokens: (row) => directionMetric(row, row.promptTokens, row.inputUnreported).value,
  completionTokens: (row) => directionMetric(row, row.completionTokens, row.outputUnreported).value,
  cachedTokens: (row) => cachedMetric(row).value,
  totalTokens: (row) => tokenMetric(row).value,
  cost: (row) => costMetric(row).value,
  inputCost: (row) => sharesComplete(row) ? row.inputCost : null,
  cachedCost: (row) => sharesComplete(row) ? row.cachedCost : null,
  outputCost: (row) => sharesComplete(row) ? row.outputCost : null,
};

function sortData(dataMap, pendingMap = {}, sortBy, sortOrder) {
  const sortValue = (row) => {
    if (Object.hasOwn(metricSort, sortBy)) return metricSort[sortBy](row);
    const value = row[sortBy];
    return typeof value === "string" ? value.toLowerCase() : value;
  };
  return Object.entries(dataMap || {})
    .map(([key, data]) => {
      const totalTokens = (data.promptTokens || 0) + (data.completionTokens || 0);
      const cachedTokens = data.cachedTokens || 0;
      const nonCachedInput = Math.max(0, (data.promptTokens || 0) - cachedTokens);
      // Estimate cost shares from measured tokens, with cached tokens included in the input count.
      const complete = sharesComplete(data);
      const rate = complete && totalTokens > 0 ? (data.cost || 0) / totalTokens : 0;
      return {
        ...data,
        key,
        totalTokens,
        inputCost: complete ? nonCachedInput * rate : null,
        cachedCost: complete ? cachedTokens * rate : null,
        outputCost: complete ? (data.completionTokens || 0) * rate : null,
        pending: pendingMap[key] || 0,
      };
    })
    .sort((a, b) => compareValues(sortValue(a), sortValue(b), sortOrder));
}

function getGroupKey(item, keyField) {
  switch (keyField) {
    case "rawModel": return item.rawModel || "Unknown Model";
    case "accountName": return item.accountName || `Account ${item.connectionId?.slice(0, 8)}...` || "Unknown Account";
    case "keyName": return item.apiKeyMasked ? `${item.keyName} (${item.apiKeyMasked})` : item.keyName || "Unknown Key";
    case "endpoint": return item.endpoint || "Unknown Endpoint";
    default: return item[keyField] || "Unknown";
  }
}

function groupDataByKey(data, keyField, sortBy, sortOrder) {
  if (!Array.isArray(data)) return [];
  const groups = {};
  data.forEach((item) => {
    const gk = getGroupKey(item, keyField);
    if (!groups[gk]) {
      groups[gk] = {
        groupKey: gk,
        summary: { requests: 0, promptTokens: 0, completionTokens: 0, cachedTokens: 0, totalTokens: 0, cost: 0, inputCost: 0, cachedCost: 0, outputCost: 0, lastUsed: null, pending: 0 },
        items: [],
      };
    }
    const s = groups[gk].summary;
    addCoverage(s, item);
    s.requests += item.requests || 0;
    s.promptTokens += item.promptTokens || 0;
    s.completionTokens += item.completionTokens || 0;
    s.cachedTokens += item.cachedTokens || 0;
    s.totalTokens += item.totalTokens || 0;
    s.cost += item.cost || 0;
    for (const field of ["inputCost", "cachedCost", "outputCost"]) {
      s[field] = s[field] === null || item[field] === null ? null : s[field] + item[field];
    }
    s.pending += item.pending || 0;
    if (item.lastUsed && (!s.lastUsed || new Date(item.lastUsed) > new Date(s.lastUsed))) {
      s.lastUsed = item.lastUsed;
    }
    groups[gk].items.push(item);
  });
  const grouped = Object.values(groups);
  if (Object.hasOwn(metricSort, sortBy)) {
    const value = metricSort[sortBy];
    grouped.sort((a, b) => compareValues(value(a.summary), value(b.summary), sortOrder));
  }
  return grouped;
}

const MODEL_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ACCOUNT_COLUMNS = [
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "accountName", label: "Account" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const API_KEY_COLUMNS = [
  { field: "keyName", label: "API Key Name" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const ENDPOINT_COLUMNS = [
  { field: "endpoint", label: "Endpoint" },
  { field: "rawModel", label: "Model" },
  { field: "provider", label: "Provider" },
  { field: "requests", label: "Requests", align: "right" },
  { field: "lastUsed", label: "Last Used", align: "right" },
];

const TABLE_OPTIONS = [
  { value: "model", label: "Usage by Model" },
  { value: "account", label: "Usage by Account" },
  { value: "apiKey", label: "Usage by API Key" },
  { value: "endpoint", label: "Usage by Endpoint" },
];

const PERIODS = [
  { value: "today", label: "Today" },
  { value: "24h", label: "24h" },
  { value: "7d", label: "7D" },
  { value: "30d", label: "30D" },
  { value: "60d", label: "60D" },
  { value: "all", label: "All" },
];

export default function UsageStats({ period: periodProp, setPeriod: setPeriodProp, hidePeriodSelector = false } = {}) {
  const tf = useTf();
  const router = useRouter();
  const searchParams = useSearchParams();

  const sortBy = searchParams.get("sortBy") || "rawModel";
  const sortOrder = searchParams.get("sortOrder") || "asc";

  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [fetching, setFetching] = useState(false);
  const [tableView, setTableView] = useState("model");
  const [viewMode, setViewMode] = useState("costs");
  const [periodLocal, setPeriodLocal] = useState("today");
  const isInitialLoad = useRef(true);
  const hasLoadedStats = useRef(false);
  const period = periodProp ?? periodLocal;
  const setPeriod = setPeriodProp ?? setPeriodLocal;

  // Fetch filtered stats via REST when period changes
  useEffect(() => {
    // First load: show full spinner; subsequent: show subtle fetching indicator
    if (isInitialLoad.current) {
      isInitialLoad.current = false;
      setLoading(true);
    } else {
      setFetching(true);
    }

    fetch(`/api/usage/stats?period=${period}`)
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data) {
          hasLoadedStats.current = true;
          setStats((prev) => ({ ...prev, ...data, ...readCoverage(data) }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoading(false);
        setFetching(false);
      });
  }, [period]);

  // SSE connection - real-time updates for activeRequests + recentRequests only
  useEffect(() => {
    const es = new EventSource("/api/usage/stream");

    es.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data);
        // Always merge only real-time fields, never overwrite full stats from REST
        setStats((prev) => {
          if (!prev) return prev;
          return {
            ...prev,
            activeRequests: data.activeRequests,
            recentRequests: data.recentRequests,
            errorProvider: data.errorProvider,
            pending: data.pending,
          };
        });
        if (hasLoadedStats.current) setLoading(false);
      } catch (err) {
        console.error("[SSE CLIENT] parse error:", err);
      }
    };

    es.onerror = () => setLoading(false);

    return () => es.close();
  }, []);

  const toggleSort = useCallback((tableType, field) => {
    const params = new URLSearchParams(searchParams.toString());
    if (params.get("sortBy") === field) {
      params.set("sortOrder", params.get("sortOrder") === "asc" ? "desc" : "asc");
    } else {
      params.set("sortBy", field);
      params.set("sortOrder", "asc");
    }
    router.replace(`?${params.toString()}`, { scroll: false });
  }, [searchParams, router]);

  // Compute active table data
  const activeTableConfig = useMemo(() => {
    if (!stats) return null;
    switch (tableView) {
      case "model": {
        const pendingMap = stats.pending?.byModel || {};
        return {
          columns: MODEL_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byModel, pendingMap, sortBy, sortOrder), "rawModel", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-models",
          emptyMessage: "No usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="metric-value px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-brand-500" : ""}`}>{item.rawModel}</td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="metric-value px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "account": {
        const pendingMap = {};
        if (stats?.pending?.byAccount) {
          Object.entries(stats.byAccount || {}).forEach(([accountKey, data]) => {
            const connPending = stats.pending.byAccount[data.connectionId];
            if (connPending) {
              const modelKey = data.provider ? `${data.rawModel} (${data.provider})` : data.rawModel;
              pendingMap[accountKey] = connPending[modelKey] || 0;
            }
          });
        }
        return {
          columns: ACCOUNT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byAccount, pendingMap, sortBy, sortOrder), "accountName", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-accounts",
          emptyMessage: "No account-specific usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="metric-value px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-brand-500" : ""}`}>{item.accountName || tf("Account {id}...", { id: item.connectionId?.slice(0, 8) })}</td>
              <td className={`px-6 py-3 font-medium transition-colors ${item.pending > 0 ? "text-brand-500" : ""}`}>{item.rawModel}</td>
              <td className="px-6 py-3"><Badge variant={item.pending > 0 ? "primary" : "neutral"} size="sm">{item.provider}</Badge></td>
              <td className="metric-value px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "apiKey": {
        return {
          columns: API_KEY_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byApiKey, {}, sortBy, sortOrder), "keyName", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-apikeys",
          emptyMessage: "No API key usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="metric-value px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium font-mono text-[12px]">{item.apiKeyMasked || item.keyName}</td>
              <td className="px-6 py-3">{item.rawModel}</td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="metric-value px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
      case "endpoint":
      default: {
        return {
          columns: ENDPOINT_COLUMNS,
          groupedData: groupDataByKey(sortData(stats.byEndpoint, {}, sortBy, sortOrder), "endpoint", sortBy, sortOrder),
          storageKey: "usage-stats:expanded-endpoints",
          emptyMessage: "No endpoint usage recorded yet.",
          renderSummaryCells: (group) => (
            <>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="px-6 py-3 text-text-muted">—</td>
              <td className="metric-value px-6 py-3 text-right">{fmt(group.summary.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(group.summary.lastUsed)}</td>
            </>
          ),
          renderDetailCells: (item) => (
            <>
              <td className="px-6 py-3 font-medium font-mono text-[13px]">{item.endpoint}</td>
              <td className="px-6 py-3">{item.rawModel}</td>
              <td className="px-6 py-3"><Badge variant="neutral" size="sm">{item.provider}</Badge></td>
              <td className="metric-value px-6 py-3 text-right">{fmt(item.requests)}</td>
              <td className="metric-value px-6 py-3 text-right text-text-muted whitespace-nowrap">{fmtTime(item.lastUsed)}</td>
            </>
          ),
        };
      }
    }
  }, [stats, tableView, sortBy, sortOrder, tf]);

  if (!stats && !loading) return <div className="text-text-muted">Failed to load usage statistics.</div>;

  const spinner = (
    <div className="flex items-center justify-center py-12 text-text-muted">
      <span className="material-symbols-outlined text-[32px] animate-spin">progress_activity</span>
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      {/* Period selector (hidden when controlled by parent) */}
      {!hidePeriodSelector && (
        <div className="flex w-full items-center gap-2 sm:w-auto sm:self-end">
          <div className="grid flex-1 grid-cols-6 items-center gap-1 rounded-[8px] border border-border bg-bg-alt p-1 sm:flex sm:flex-none">
            {PERIODS.map((p) => (
              <button
                key={p.value}
                onClick={() => setPeriod(p.value)}
                disabled={fetching}
                className={`rounded-[6px] px-3 py-1 text-[13px] font-medium transition-colors ${period === p.value ? "nav-active text-text-main" : "text-text-muted hover:bg-surface-2 hover:text-text-main"}`}
              >
                {p.label}
              </button>
            ))}
          </div>
          {fetching && (
            <span className="material-symbols-outlined text-[16px] text-text-muted animate-spin">progress_activity</span>
          )}
        </div>
      )}

      {/* Overview cards */}
      {loading ? spinner : <OverviewCards stats={stats} />}

      {/* Live route map */}
      {loading ? spinner : <LiveRoutes />}

      {/* Usage chart (2/3) + compact recent-requests feed (1/3) sharing one row */}
      {loading ? spinner : (
        <div className="grid min-w-0 grid-cols-1 gap-3 xl:min-h-[400px] xl:grid-cols-3">
          <div className="min-w-0 xl:col-span-2 [&>*]:h-full">
            <UsageChart period={period} />
          </div>
          <div className="relative min-w-0 xl:min-h-0">
            <div className="xl:absolute xl:inset-0">
              <RecentRequests requests={stats.recentRequests || []} />
            </div>
          </div>
        </div>
      )}

      {/* Provider and model breakdown charts */}
      {!loading && (stats.byProvider || stats.byModel) && (
        <div className="grid min-w-0 grid-cols-1 gap-2 lg:grid-cols-2">
          <ProviderBarChart byProvider={stats.byProvider} />
          <TopModelsChart byModel={stats.byModel} />
          {tokenMetric(totalsRow(stats)).status && (
            <p className="text-[11px] text-text-muted lg:col-span-2">{translate("Charts include only known measurements.")}</p>
          )}
        </div>
      )}

      {/* Table with dropdown selector */}
      <div className="flex flex-col gap-3">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <select
            value={tableView}
            onChange={(e) => setTableView(e.target.value)}
            className="w-full rounded-[8px] border border-border bg-surface px-3 py-1.5 text-[13px] font-medium text-text-main focus:outline-none focus:ring-2 focus:ring-brand-500/50 sm:w-auto"
            style={{ colorScheme: 'auto' }}
          >
            {TABLE_OPTIONS.map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
          <div className="grid grid-cols-2 items-center gap-1 rounded-[8px] border border-border bg-bg-alt p-1 sm:flex">
            <button
              onClick={() => setViewMode("costs")}
              className={`rounded-[6px] px-3 py-1 text-[13px] font-medium transition-colors ${viewMode === "costs" ? "nav-active text-text-main" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Costs
            </button>
            <button
              onClick={() => setViewMode("tokens")}
              className={`rounded-[6px] px-3 py-1 text-[13px] font-medium transition-colors ${viewMode === "tokens" ? "nav-active text-text-main" : "text-text-muted hover:text-text-main hover:bg-surface-2"}`}
            >
              Tokens
            </button>
          </div>
        </div>
        {loading ? spinner : activeTableConfig && (
          <UsageTable
            title=""
            columns={activeTableConfig.columns}
            groupedData={activeTableConfig.groupedData}
            tableType={tableView}
            sortBy={sortBy}
            sortOrder={sortOrder}
            onToggleSort={toggleSort}
            viewMode={viewMode}
            storageKey={activeTableConfig.storageKey}
            renderSummaryCells={activeTableConfig.renderSummaryCells}
            renderDetailCells={activeTableConfig.renderDetailCells}
            emptyMessage={activeTableConfig.emptyMessage}
          />
        )}
      </div>
    </div>
  );
}
