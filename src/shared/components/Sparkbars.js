"use client";

import PropTypes from "prop-types";
import { cn } from "@/shared/utils/cn";

/**
 * Compact bar sparkline with a dashed "Avg" reference line and one highlighted bar
 * (defaults to the most recent bucket). Pure CSS — cheap enough for KPI tiles.
 */
export default function Sparkbars({
  data = [],
  highlightIndex,
  startLabel,
  endLabel,
  height = 44,
  formatValue = (v) => String(v),
  labels,
  className,
}) {
  const values = data.map((v) => (Number.isFinite(v) ? v : 0));
  const max = Math.max(...values, 0);
  const nonZero = values.filter((v) => v > 0);
  const avg = nonZero.length ? nonZero.reduce((a, b) => a + b, 0) / values.length : 0;
  const hi = highlightIndex ?? values.length - 1;
  const avgPct = max > 0 ? Math.min(100, (avg / max) * 100) : 0;

  return (
    <div className={cn("w-full", className)}>
      <div className="relative" style={{ height }}>
        <div className="flex h-full items-end gap-[3px] pl-[2px]">
          {values.map((v, i) => (
            <div
              key={i}
              title={labels?.[i] ? `${labels[i]} · ${formatValue(v)}` : formatValue(v)}
              className={cn(
                "flex-1 rounded-t-[2px] transition-colors",
                i === hi ? "bg-highlight" : "bg-surface-3 hover:bg-text-subtle/50",
              )}
              style={{ height: `${max > 0 ? Math.max(8, (v / max) * 100) : 8}%` }}
            />
          ))}
        </div>
        {avg > 0 && (
          <div
            className="pointer-events-none absolute inset-x-0 border-t border-dashed border-avg"
            style={{ bottom: `${avgPct}%` }}
          >
            <span className="avg-flag absolute left-0 top-0 flex h-[18px] -translate-y-1/2 items-center bg-brand-500 pl-1.5 pr-3 text-[10px] font-medium text-white">
              Avg
            </span>
          </div>
        )}
      </div>
      {(startLabel || endLabel) && (
        <div className="mt-2 flex justify-between border-t border-dashed border-border pt-1.5 text-[11px] text-text-subtle">
          <span>{startLabel}</span>
          <span>{endLabel}</span>
        </div>
      )}
    </div>
  );
}

Sparkbars.propTypes = {
  data: PropTypes.arrayOf(PropTypes.number),
  highlightIndex: PropTypes.number,
  startLabel: PropTypes.node,
  endLabel: PropTypes.node,
  height: PropTypes.number,
  formatValue: PropTypes.func,
  labels: PropTypes.arrayOf(PropTypes.string),
  className: PropTypes.string,
};
