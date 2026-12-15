"use client";

import { useTheme } from "@/shared/hooks/useTheme";
import { cn } from "@/shared/utils/cn";
import { translate, useTf } from "@/i18n/runtime";

export default function ThemeToggle({ className, variant = "default" }) {
  const tf = useTf();
  const { isDark, toggleTheme } = useTheme();

  const variants = {
    default: cn(
      "flex size-8 items-center justify-center rounded-[8px] border border-border bg-surface text-text-muted hover:text-text-main hover:bg-surface-2 transition-colors"
    ),
    card: cn(
      "flex items-center justify-center size-11 rounded-full",
      "bg-surface/60 hover:bg-surface",
      "border border-border",
      "backdrop-blur-md shadow-sm hover:shadow-[var(--shadow-warm)]",
      "text-text-muted hover:text-brand-500",
      "transition-all group"
    ),
  };

  return (
    <button
      onClick={toggleTheme}
      className={cn(variants[variant], className)}
      aria-label={tf("Switch to {mode} mode", { mode: translate(isDark ? "Light" : "Dark").toLowerCase() })}
      title={tf("Switch to {mode} mode", { mode: translate(isDark ? "Light" : "Dark").toLowerCase() })}
    >
      <span
        className={cn(
          variant === "card" ? "material-symbols-outlined text-[22px]" : "material-symbols-outlined text-[18px]",
          variant === "card" && "transition-transform duration-300 group-hover:rotate-12"
        )}
      >
        {isDark ? "light_mode" : "dark_mode"}
      </span>
    </button>
  );
}
