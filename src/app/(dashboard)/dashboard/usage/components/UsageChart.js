"use client";

import { useState, useEffect, useCallback } from "react";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import { StepChart, StatTabs, ChartEmpty, CHART } from "@/shared/components/charts";
import { fmtCompactTokens } from "./tokenDisplay";
import { useTf } from "@/i18n/runtime";

const fmtCost = (n) => `$${(n || 0).toFixed(4)}`;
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
  cost:     { dataKey: "cost",     color: CHART.indigo, formatter: fmtCost,     label: "Cost" },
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
    fetchData();
  }, [fetchData]);

  const cfg = VIEW_CONFIG[viewMode];
  const hasData = data.some((d) => (d[cfg.dataKey] || 0) > 0);
  const totalOf = (key) => data.reduce((sum, d) => sum + (Number(d[key]) || 0), 0);

  return (
    <Card className="flex min-w-0 flex-col gap-4 p-3 sm:p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-[15px] font-medium tracking-tight text-text-main">Usage over time</h3>
        {loading && <span className="material-symbols-outlined animate-spin text-[16px] text-text-subtle">progress_activity</span>}
      </div>
      <StatTabs
        items={VIEW_MODES.map((m) => ({
          key: m.value,
          label: m.label,
          value:
            m.value === "cost"
              ? "$" + totalOf("cost").toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
              : VIEW_CONFIG[m.value].formatter(totalOf(VIEW_CONFIG[m.value].dataKey)),
          color: VIEW_CONFIG[m.value].color,
        }))}
        active={viewMode}
        onChange={setViewMode}
      />

      {loading && !data.length ? (
        <div className="skeleton h-[240px] w-full rounded-[8px]" />
      ) : !hasData ? (
        <ChartEmpty height={240}>{tf(`No ${cfg.label.toLowerCase()} recorded for this period`)}</ChartEmpty>
      ) : (
        <StepChart
          data={data}
          height={240}
          series={[{ key: cfg.dataKey, name: cfg.label, color: cfg.color, area: true }]}
          formatter={cfg.formatter}
          showAvgOf={cfg.dataKey}
        />
      )}
    </Card>
  );
}

UsageChart.propTypes = {
  period: PropTypes.string,
};
