import { useId } from "react";
import { DAYBREAK_BLUE_MODELS } from "@/shared/constants/keyAccess.js";

export function DaybreakBlueField({ checked, disabled, onChange }) {
  const helpId = useId();
  return (
    <div>
      <label className="inline-flex min-h-11 items-center gap-2 text-[13px] font-medium">
        <input
          type="checkbox"
          checked={checked}
          disabled={disabled}
          aria-describedby={helpId}
          onChange={(event) => onChange(event.target.checked)}
        />
        <span>Daybreak Blue (cyber access program)</span>
      </label>
      <p id={helpId} className="text-xs text-text-muted">
        Use Daybreak Blue on supported Codex models. This setting overrides the model and combo allow list.
      </p>
    </div>
  );
}

export function DaybreakBlueModelList() {
  return (
    <div className="mt-2 space-y-1 text-xs">
      <p>This key is locked to these models:</p>
      <ul className="flex flex-wrap gap-2">
        {DAYBREAK_BLUE_MODELS.map((model) => (
          <li key={model} className="rounded border border-border px-2 py-1">
            <code data-i18n-skip>{model}</code>
          </li>
        ))}
      </ul>
    </div>
  );
}
