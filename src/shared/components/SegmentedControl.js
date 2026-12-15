"use client";

import { cn } from "@/shared/utils/cn";

export default function SegmentedControl({
  options = [],
  value,
  onChange,
  size = "md",
  variant = "chips",
  className,
}) {
  const sizes = {
    sm: "h-6 text-xs",
    md: "h-7 text-[13px]",
    lg: "h-9 text-sm",
  };

  if (variant === "underline") {
    return (
      <div role="tablist" className={cn("flex items-end gap-6 overflow-x-auto overflow-y-hidden [scrollbar-width:none] [&::-webkit-scrollbar]:hidden border-b border-border", className)}>
        {options.map((option) => {
          const active = value === option.value;
          return (
            <button
              key={option.value}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onChange(option.value)}
              className={cn(
                "relative shrink-0 inline-flex items-center pb-2.5 pt-1 text-[13px] transition-colors focus-ring rounded-[4px]",
                active ? "font-medium text-text-main" : "text-text-muted hover:text-text-main",
              )}
            >
              {option.icon && <span className="material-symbols-outlined text-[16px] mr-1.5">{option.icon}</span>}
              {option.label}
              {active && <span className="absolute inset-x-0 -bottom-px h-[2px] rounded-full bg-brand-500" />}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className={cn(
        "inline-flex items-center gap-0.5 p-[3px] rounded-[9px] overflow-x-auto",
        "bg-surface border border-border",
        className
      )}
    >
      {options.map((option) => (
        <button
          key={option.value}
          onClick={() => onChange(option.value)}
          className={cn(
            "shrink-0 inline-flex items-center px-3 rounded-[6px] font-medium transition-colors",
            sizes[size],
            value === option.value
              ? "nav-active"
              : "text-text-muted hover:text-text-main hover:bg-surface-2"
          )}
        >
          {option.icon && (
            <span className="material-symbols-outlined text-[16px] mr-1.5">
              {option.icon}
            </span>
          )}
          {option.label}
        </button>
      ))}
    </div>
  );
}
