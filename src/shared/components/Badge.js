"use client";

import { cn } from "@/shared/utils/cn";

const variants = {
  default: "bg-surface-2 text-text-muted border border-border",
  primary: "bg-brand-500/15 text-brand-700 dark:text-brand-300 border border-brand-500/20",
  success: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300 border border-emerald-500/20",
  warning: "bg-amber-500/12 text-amber-700 dark:text-amber-300 border border-amber-500/20",
  error: "bg-rose-500/12 text-rose-700 dark:text-rose-300 border border-rose-500/20",
  info: "bg-indigo-500/15 text-indigo-700 dark:text-indigo-300 border border-indigo-500/20",
};

const sizes = {
  sm: "px-1.5 py-px text-[10px]",
  md: "px-2 py-0.5 text-xs",
  lg: "px-2.5 py-1 text-[13px]",
};

export default function Badge({
  children,
  variant = "default",
  size = "md",
  dot = false,
  icon,
  mono = false,
  className,
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 rounded-[5px] font-medium",
        variants[variant],
        sizes[size],
        mono && "font-mono font-normal tracking-tight",
        className
      )}
    >
      {dot && (
        <span
          className={cn(
            "size-1.5 rounded-full",
            variant === "success" && "bg-emerald-400",
            variant === "warning" && "bg-amber-400",
            variant === "error" && "bg-rose-500",
            variant === "info" && "bg-indigo-400",
            variant === "primary" && "bg-brand-500",
            variant === "default" && "bg-text-subtle"
          )}
        />
      )}
      {icon && <span className="material-symbols-outlined text-[14px]">{icon}</span>}
      {children}
    </span>
  );
}
