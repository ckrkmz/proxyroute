"use client";

import { useState, useMemo } from "react";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import SegmentedControl from "@/shared/components/SegmentedControl";
import { PairedBars, ColumnChart, ChartLegend, ChartEmpty, CHART } from "@/shared/components/charts";
import { fmtCompactTokens } from "./tokenDisplay";

const MODES = [
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
];

export default function ProviderBarChart({ byProvider }) {
  const [viewMode, setViewMode] = useState("tokens");

  const chartData = useMemo(() => {
    if (!byProvider) return [];
    return Object.entries(byProvider)
      .map(([id, data]) => ({
        name: id,
        input: data.promptTokens || 0,
        output: data.completionTokens || 0,
        tokens: (data.promptTokens || 0) + (data.completionTokens || 0),
        requests: data.requests || 0,
      }))
      .filter((d) => d[viewMode] > 0)
      .sort((a, b) => b[viewMode] - a[viewMode])
      .slice(0, 12);
  }, [byProvider, viewMode]);

  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[15px] font-medium tracking-tight text-text-main">By provider</h3>
        <SegmentedControl options={MODES} value={viewMode} onChange={setViewMode} size="sm" />
      </div>
      {viewMode === "tokens" ? (
        <ChartLegend items={[{ label: "Input", color: CHART.amber }, { label: "Output", color: "var(--color-text-main)" }]} />
      ) : (
        <ChartLegend items={[{ label: "Requests", color: CHART.track }, { label: "Busiest", color: CHART.highlight }]} />
      )}

      {!chartData.length ? (
        <ChartEmpty height={200}>No provider usage yet</ChartEmpty>
      ) : viewMode === "tokens" ? (
        <PairedBars
          data={chartData}
          xKey="name"
          height={200}
          formatter={fmtCompactTokens}
          a={{ key: "input", name: "Input", color: CHART.amber }}
          b={{ key: "output", name: "Output", color: CHART.white }}
        />
      ) : (
        <ColumnChart
          data={chartData}
          dataKey="requests"
          xKey="name"
          name="Requests"
          height={200}
          formatter={(v) => String(Math.round(v))}
          highlight="max"
          xAxisProps={{ interval: 0, tickFormatter: (v) => (v.length > 10 ? `${v.slice(0, 10)}…` : v), minTickGap: 0 }}
        />
      )}
    </Card>
  );
}

ProviderBarChart.propTypes = {
  byProvider: PropTypes.object,
};
