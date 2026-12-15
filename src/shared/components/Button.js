"use client";

import { cn } from "@/shared/utils/cn";

const variants = {
  primary: "bg-gradient-to-b from-brand-400 to-brand-500 hover:from-[#f0a040] hover:to-brand-400 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.22),0_1px_2px_rgba(0,0,0,0.3)] disabled:bg-surface-3 disabled:text-text-muted disabled:shadow-none",
  secondary: "bg-surface hover:bg-surface-2 text-text-main border border-border disabled:opacity-50",
  outline: "border border-border bg-transparent text-text-main hover:bg-surface-2 hover:border-brand-500/40",
  ghost: "text-text-muted hover:bg-surface-2 hover:text-text-main",
  danger: "bg-red-600 hover:bg-red-500 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] disabled:bg-surface-3 disabled:text-text-muted",
  success: "bg-emerald-600 hover:bg-emerald-500 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.18)] disabled:bg-surface-3 disabled:text-text-muted",
};

const sizes = {
  xs: "h-6 px-2 text-[11px] rounded-[6px] gap-1",
  sm: "h-7 px-2.5 text-xs rounded-[7px] gap-1.5",
  md: "h-8 px-3 text-[13px] rounded-[8px]",
  lg: "h-12 px-5 text-[15px] rounded-[10px] gap-2",
};

export default function Button({
  children,
  variant = "primary",
  size = "md",
  icon,
  iconRight,
  disabled = false,
  loading = false,
  fullWidth = false,
  className,
  ...props
}) {
  return (
    <button
      className={cn(
        "inline-flex min-w-0 items-center justify-center gap-2 whitespace-nowrap font-medium transition-colors duration-150 ease-out cursor-pointer",
        "focus-ring active:scale-[0.98] disabled:opacity-45 disabled:cursor-not-allowed disabled:active:scale-100",
        variants[variant],
        sizes[size],
        fullWidth && "w-full",
        className
      )}
      disabled={disabled || loading}
      {...props}
    >
      {loading ? (
        <span className={cn("material-symbols-outlined animate-spin", size === "xs" || size === "sm" ? "text-[14px]" : "text-[16px]")}>progress_activity</span>
      ) : icon ? (
        <span className={cn("material-symbols-outlined", size === "xs" || size === "sm" ? "text-[14px]" : "text-[16px]")}>{icon}</span>
      ) : null}
      {children}
      {iconRight && !loading && (
        <span className={cn("material-symbols-outlined", size === "xs" || size === "sm" ? "text-[14px]" : "text-[16px]")}>{iconRight}</span>
      )}
    </button>
  );
}
