"use client";

import { useState, useMemo } from "react";
import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import SegmentedControl from "@/shared/components/SegmentedControl";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { RankList } from "@/shared/components/charts";
import { fmtCompactTokens } from "./tokenDisplay";

const MODES = [
  { value: "tokens", label: "Tokens" },
  { value: "requests", label: "Requests" },
];

export default function TopModelsChart({ byModel }) {
  const [viewMode, setViewMode] = useState("tokens");

  const rows = useMemo(() => {
    if (!byModel) return [];
    return Object.entries(byModel)
      .map(([key, data]) => {
        const providerId = key.match(/\(([^)]+)\)$/)?.[1] || data.provider || "";
        return {
          key,
          label: data.rawModel || "Unknown",
          sub: data.provider,
          value: viewMode === "tokens" ? (data.promptTokens || 0) + (data.completionTokens || 0) : data.requests || 0,
          icon: (
            <ProviderIcon
              src={getProviderIconSrc(providerId)}
              alt={data.provider || ""}
              size={14}
              className="shrink-0 rounded object-contain"
              fallbackText={String(data.provider || "?").slice(0, 2).toUpperCase()}
            />
          ),
        };
      })
      .filter((d) => d.value > 0)
      .sort((a, b) => b.value - a.value)
      .slice(0, 6);
  }, [byModel, viewMode]);

  return (
    <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-[15px] font-medium tracking-tight text-text-main">Top models</h3>
        <SegmentedControl options={MODES} value={viewMode} onChange={setViewMode} size="sm" />
      </div>
      <RankList
        rows={rows}
        formatter={viewMode === "tokens" ? fmtCompactTokens : (v) => v.toLocaleString("en-US")}
        empty="No model usage yet"
      />
    </Card>
  );
}

TopModelsChart.propTypes = {
  byModel: PropTypes.object,
};
