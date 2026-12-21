"use client";

import { useMemo, useState } from "react";

const CUSTOM_VALUE = "__custom__";

export default function ApiKeySelect({ value, onChange, apiKeys = [], cloudEnabled = false, keepExisting = false, className = "" }) {
  // Custom mode is sticky once the user types, so an emptied input doesn't jump back to a dropdown option
  const [customMode, setCustomMode] = useState(false);

  const options = useMemo(
    () => [
      ...(keepExisting ? [{ value: "", label: "Keep the key for this endpoint" }] : []),
      ...apiKeys.filter(k => k.key).map((k, i) => ({
        value: "key:" + (k.id || i), label: k.name || "API Key " + (i + 1), key: k.key,
      })),
      { value: CUSTOM_VALUE, label: "Custom...", url: "" },
    ],
    [apiKeys, keepExisting]
  );

  // Derive the active option from value — no sync effects needed when the parent updates it
  const matched = value ? options.find((o) => o.key === value) : null;
  const mode = matched ? matched.value : (customMode || value ? CUSTOM_VALUE : (options[0]?.value ?? CUSTOM_VALUE));
  const inputValue = value || "";
  const isCustom = mode === CUSTOM_VALUE;
  const noKeys = apiKeys.length === 0 && !customMode && !value;

  const handleSelect = (e) => {
    const next = e.target.value;

    if (next === CUSTOM_VALUE) {
      setCustomMode(true);
      onChange("");
      return;
    }
    setCustomMode(false);
    const opt = options.find((o) => o.value === next);
    if (opt) onChange(opt.key ?? "");
  };

  const handleCustomInput = (e) => {
    const v = e.target.value;
    setCustomMode(true);
    onChange(v);
  };

  if (noKeys && !keepExisting) {
    return (
      <span className={`min-w-0 rounded-[8px] bg-bg-alt px-2 py-2 text-[12px] text-text-muted sm:py-1.5 ${className}`}>
        {cloudEnabled ? "No API keys - Create one in Keys page" : "sk_proxyroute (default)"}
      </span>
    );
  }

  return (
    <div className={`flex flex-col gap-1.5 ${className}`}>
      <div className="flex items-center gap-2">
        <select
          aria-label="API Key"
          value={mode}
          onChange={handleSelect}
          className="flex-1 min-w-0 px-2 py-2 bg-bg-alt rounded-[8px] text-[12px] border border-border focus:outline-none focus:ring-2 focus:ring-brand-500/20 sm:py-1.5"
        >
          {options.map((o) => (
            <option key={o.value} value={o.value}>{o.label}</option>
          ))}
        </select>
      </div>
      {isCustom && (
        <input
          type="password"
          autoComplete="off"
          value={inputValue}
          onChange={handleCustomInput}
          placeholder="sk-..."
          className="w-full min-w-0 px-2 py-2 bg-bg-alt rounded-[8px] border border-border text-[12px] focus:outline-none focus:ring-2 focus:ring-brand-500/20 sm:py-1.5"
        />
      )}
    </div>
  );
}
