"use client";

import PropTypes from "prop-types";
import Card from "@/shared/components/Card";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);
const fmtCost = (n) => `$${(n || 0).toFixed(2)}`;

function Kpi({ label, value, tone, sub }) {
  return (
    <Card padding="none" className="flex min-w-0 flex-col p-4">
      <span className="text-[13px] text-text-main">{label}</span>
      <span className={`metric-value mt-3 w-full truncate text-[24px] leading-none ${tone || "text-text-main"}`} title={value}>
        {value}
      </span>
      <span className="mt-1.5 text-[11px] text-text-subtle">{sub}</span>
    </Card>
  );
}

Kpi.propTypes = {
  label: PropTypes.string,
  value: PropTypes.string,
  tone: PropTypes.string,
  sub: PropTypes.string,
};

export default function OverviewCards({ stats }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
      <Kpi label="Total Requests" value={fmt(stats.totalRequests)} sub="selected period" />
      <Kpi label="Input Tokens" value={fmt(stats.totalPromptTokens)} sub="prompt" />
      <Kpi label="Cached Tokens" value={fmt(stats.totalCachedTokens)} tone="text-indigo-300" sub="cache reads" />
      <Kpi label="Output Tokens" value={fmt(stats.totalCompletionTokens)} tone="text-[#e5b33a]" sub="completion" />
      <Kpi label="Est. Cost" value={`~${fmtCost(stats.totalCost)}`} tone="text-brand-400" sub="estimated, not billing" />
    </div>
  );
}

OverviewCards.propTypes = {
  stats: PropTypes.object.isRequired,
};
