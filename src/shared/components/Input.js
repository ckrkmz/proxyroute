"use client";

import { cn } from "@/shared/utils/cn";

export default function Input({
  label,
  type = "text",
  placeholder,
  value,
  onChange,
  error,
  hint,
  icon,
  leading,
  trailing,
  disabled = false,
  required = false,
  className,
  inputClassName,
  ...props
}) {
  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      {label && (
        <label htmlFor={props.id} className="text-[13px] font-medium text-text-muted">
          {label}
          {required && <span className="text-red-500 ml-1">*</span>}
        </label>
      )}
      <div
        className={cn(
          "focus-ring-within relative flex items-stretch overflow-hidden rounded-[8px] border bg-bg-alt transition-colors",
          error ? "border-red-500/50" : "border-border hover:border-text-subtle/40",
          disabled && "opacity-45",
        )}
      >
        {leading != null && (
          <span className="flex shrink-0 items-center border-r border-border px-3 text-[13px] text-text-muted">
            {leading}
          </span>
        )}
        {icon && (
          <span className="pointer-events-none flex shrink-0 items-center pl-3 text-text-muted">
            <span className="material-symbols-outlined text-[18px]">{icon}</span>
          </span>
        )}
        <input
          type={type}
          placeholder={placeholder}
          value={value}
          onChange={onChange}
          required={required}
          disabled={disabled}
          className={cn(
            "min-w-0 flex-1 bg-transparent py-2 px-3 text-text-main placeholder:text-text-subtle",
            "focus:outline-none disabled:cursor-not-allowed",
            // iOS zoom fix
            "text-[16px] sm:text-[13px]",
            icon && "pl-2",
            inputClassName
          )}
          {...props}
        />
        {trailing != null && (
          <span className="flex shrink-0 items-center border-l border-border px-3 text-[13px] text-text-muted">
            {trailing}
          </span>
        )}
      </div>
      {error && (
        <p className="text-xs text-red-500 flex items-center gap-1">
          <span className="material-symbols-outlined text-[14px]">error</span>
          {error}
        </p>
      )}
      {hint && !error && (
        <p className="text-xs text-text-muted">{hint}</p>
      )}
    </div>
  );
}
