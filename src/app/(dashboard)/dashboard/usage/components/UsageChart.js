"use client";

import { useState, useEffect, useCallback } from "react";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import { StepChart, StatTabs, ChartEmpty, CHART } from "@/shared/components/charts";
import { fmtCompactTokens } from "./tokenDisplay";
import { translate, useTf } from "@/i18n/runtime";
import { awaitingPriceText, costMetric, metricText, sumChartMetric, summaryMoney, tabParts, tokenMetric } from "./usageCoverage";

const fmtRequests = (n) => String(n || 0);

const VIEW_MODES = [
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
  { value: "cost", label: "Cost" },
];

export const REQUEST_COLOR = "#e5b33a";

const VIEW_CONFIG = {
  tokens:   { dataKey: "tokens",   color: CHART.amber,  formatter: fmtCompactTokens, label: "Tokens" },
  requests: { dataKey: "requests", color: REQUEST_COLOR, formatter: fmtRequests, label: "Requests" },
  cost:     { dataKey: "cost",     color: CHART.indigo, formatter: summaryMoney, label: "Cost" },
};

export default function UsageChart({ period = "7d" }) {
  const tf = useTf();
  const [data, setData] = useState([]);
  const [loading, setLoading] = useState(true);
  const [viewMode, setViewMode] = useState("tokens");

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch(`/api/usage/chart?period=${period}`);
      if (res.ok) {
        const json = await res.json();
        setData(json);
      }
    } catch (e) {
      console.error("Failed to fetch chart data:", e);
    } finally {
      setLoading(false);
    }
  }, [period]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Set the loading indicator when a period fetch starts.
    fetchData();
  }, [fetchData]);

  const cfg = VIEW_CONFIG[viewMode];
  const metrics = {
    tokens: data.map((b) => tokenMetric(b, b.tokens === undefined ? 0 : b.tokens)),
    requests: data.map((b) => ({ value: b.requests ?? 0 })),
    cost: data.map(costMetric),
  };
  const coverage = metrics[viewMode];
  const incomplete = coverage.some((metric) => metric.status);
  const rows = data.map((bucket, i) => ({ ...bucket, [cfg.dataKey]: coverage[i].value }));
  const hasData = coverage.some(({ value }, i) => value > 0 || (incomplete && data[i].requests > 0 && value !== null));
  const pendingCosts = data.reduce((total, bucket) => total + (bucket.pendingCosts ?? 0), 0);
  const items = VIEW_MODES.map(({ value, label }) => {
    const config = VIEW_CONFIG[value];
    const metric = sumChartMetric(data, metrics[value]);
    const text = metricText(metric, config.formatter, tf);
    const tab = tabParts(metric, config.formatter);
    const awaiting = value === "cost" && awaitingPriceText({ pendingCosts }, tf);
    return {
      key: value,
      label: translate(label),
      value: (
        <span className="block whitespace-normal" title={text}>
          <span className={tab.className}>{tab.value}</span>
          {tab.status && <span className="mt-1 block text-[11px] leading-normal text-text-muted">{tab.status}</span>}
          {awaiting && <span className="mt-1 block text-[11px] leading-normal text-text-muted">{awaiting}</span>}
        </span>
      ),
      color: config.color,
    };
  });

  return (
    <Card className="flex min-w-0 flex-col gap-4 p-3 sm:p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-medium tracking-tight text-text-main">Usage over time</h3>
        {loading && <span className="material-symbols-outlined animate-spin text-[16px] text-text-subtle">progress_activity</span>}
      </div>
      <StatTabs
        items={items}
        active={viewMode}
        onChange={setViewMode}
      />

      {loading && !data.length ? (
        <div className="skeleton h-[240px] w-full rounded-[8px]" />
      ) : !hasData ? (
        <ChartEmpty height={240}>
          {translate(incomplete
            ? sumChartMetric(data, coverage).status
            : `No ${cfg.label.toLowerCase()} recorded for this period`)}
        </ChartEmpty>
      ) : (
        <StepChart
          data={rows}
          height={240}
          series={[{ key: cfg.dataKey, name: cfg.label, color: cfg.color, area: true }]}
          formatter={cfg.formatter}
          showAvgOf={incomplete ? undefined : cfg.dataKey}
        />
      )}
      {incomplete && (
        <p className="text-[11px] text-text-muted">
          {translate(viewMode === "cost" ? "Charts include only known costs." : "Charts include only known measurements.")}
        </p>
      )}
    </Card>
  );
}

UsageChart.propTypes = {
  period: PropTypes.string,
};
