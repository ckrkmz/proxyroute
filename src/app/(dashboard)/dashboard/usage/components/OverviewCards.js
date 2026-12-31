"use client";

import PropTypes from "prop-types";
import Card from "@/shared/components/Card";
import { translate, useTf } from "@/i18n/runtime";
import {
  awaitingPriceText, cachedMetric, costMetric, directionMetric, summaryMoney, totalsRow,
} from "./usageCoverage";

const fmt = (n) => new Intl.NumberFormat().format(n || 0);

function Kpi({ label, value, tone, sub, status, awaiting, unavailable }) {
  return (
    <Card padding="none" className="flex min-w-0 flex-col p-4">
      <span className="text-[13px] text-text-main">{label}</span>
      <span
        className={`metric-value mt-3 w-full leading-none ${tone || "text-text-main"} ${unavailable
          ? "text-[15px] [overflow-wrap:anywhere]"
          : "truncate text-[24px]"}`}
        title={value}
      >
        {value}
      </span>
      <div className="mt-1.5 text-[11px] text-text-subtle">
        {sub}
        {status && <div>{translate(status)}</div>}
        {awaiting && <div>{awaiting}</div>}
      </div>
    </Card>
  );
}

Kpi.propTypes = {
  label: PropTypes.string,
  value: PropTypes.string,
  tone: PropTypes.string,
  sub: PropTypes.string,
  status: PropTypes.string,
  awaiting: PropTypes.string,
  unavailable: PropTypes.bool,
};

export default function OverviewCards({ stats }) {
  const tf = useTf();
  const row = totalsRow(stats);
  const cards = [
    { label: "Total Requests", metric: { value: row.requests }, sub: "selected period" },
    { label: "Input Tokens", metric: directionMetric(row, row.promptTokens, row.inputUnreported), sub: "prompt" },
    { label: "Cached Tokens", metric: cachedMetric(row), tone: "text-indigo-700 dark:text-indigo-300", sub: "cache reads" },
    { label: "Output Tokens", metric: directionMetric(row, row.completionTokens, row.outputUnreported), tone: "text-[#e5b33a]", sub: "completion" },
    { label: "Est. Cost", metric: costMetric(row), formatter: summaryMoney, tone: "text-brand-400", sub: "estimated, not billing", awaiting: awaitingPriceText(row, tf) },
  ];
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-5">
      {cards.map(({ label, metric, formatter = fmt, ...props }) => (
        <Kpi
          key={label}
          label={translate(label)}
          value={metric.value === null ? translate(metric.status) : formatter(metric.value)}
          status={metric.value === null ? null : metric.status}
          unavailable={metric.value === null}
          {...props}
        />
      ))}
    </div>
  );
}

OverviewCards.propTypes = {
  stats: PropTypes.object.isRequired,
};
