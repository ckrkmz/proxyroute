"use client";

import Card from "@/shared/components/Card";
import { formatLatency, formatRate } from "@/shared/utils/liveRoutes";

export default function LiveStats({ summary }) {
  const items = [
    ["Requests in window", summary.requestsInWindow, "text-text-main"],
    ["In progress", summary.inProgress, "text-brand-500"],
    ["Success rate", summary.successRate == null ? "—" : `${summary.successRate.toFixed(1)}%`, "text-success"],
    ["Output tok/s", formatRate(summary.outputTokPerSec), "text-brand-500"],
    ["Avg latency", formatLatency(summary.avgLatency), "text-indigo-300"],
  ];
  return <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">{items.map(([label, value, color]) => (
    <Card key={label} padding="sm" className="min-w-0">
      <div className="truncate text-[12.5px] text-text-main">{label}</div>
      <div className={`metric-value mt-2.5 text-[22px] leading-none ${color}`}>{value}</div>
      <div className="mt-1.5 text-[11px] text-text-subtle">live window</div>
    </Card>
  ))}</div>;
}
