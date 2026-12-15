"use client";

import { useId, useState } from "react";
import { Button, Select } from "@/shared/components";
import { ACCOUNT_STRATEGIES, MIN_WEIGHT, MAX_WEIGHT } from "@/shared/constants/accountRouting";

const strategyOptions = [
  { value: "global", label: "Use global strategy" },
  ...Object.entries(ACCOUNT_STRATEGIES).map(([value, label]) => ({ value, label })),
];
const compactInput = "h-7 py-0! sm:text-[12px]!";

function useSave() {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  async function submit(event, persist) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError(false);
    try {
      await persist();
    } catch {
      setError(true);
    } finally {
      setSaving(false);
    }
  }

  return { saving, error, submit };
}

export function StrategyForm({ providerId, initial, sticky, onSaved }) {
  const id = useId();
  const [strategy, setStrategy] = useState(initial || "");
  const { submit, saving, error } = useSave();

  function save(event) {
    const limit = Number(new FormData(event.currentTarget).get("sticky"));
    submit(event, async () => {
      const saved = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          providerRouting: { provider: providerId, strategy, stickyLimit: limit },
        }),
      });
      if (!saved.ok) throw new Error();
      onSaved(strategy, limit);
    });
  }

  return (
    <form className="flex flex-wrap items-center gap-2 text-[12px]" onSubmit={save}>
      <div className="flex items-center gap-2">
        <label htmlFor={id} className="whitespace-nowrap text-[12.5px] text-text-muted">
          Account selection
        </label>
        <Select
          id={id}
          options={strategyOptions}
          value={strategy || "global"}
          placeholder=""
          selectClassName={`${compactInput} [&>option:first-child]:hidden`}
          disabled={saving}
          onChange={(event) => setStrategy(event.target.value === "global" ? "" : event.target.value)}
        />
      </div>
      {strategy === "round-robin" && (
        <div className="flex items-center gap-2">
          <label htmlFor={id + "-sticky"} className="whitespace-nowrap text-[12.5px] text-text-muted">
            Requests per account
          </label>
          <input
            id={id + "-sticky"}
            name="sticky"
            type="number"
            min={1}
            step={1}
            required
            defaultValue={sticky || 1}
            disabled={saving}
            className="focus-ring h-7 w-14 rounded-[7px] border border-border bg-bg-alt px-1.5 text-center font-mono text-[12px] text-text-main focus:outline-none"
          />
        </div>
      )}
      <Button type="submit" size="sm" variant="outline" disabled={saving}>
        Save
      </Button>
      {error && <span role="alert" className="text-[12px] text-rose-400">Could not save routing settings.</span>}
    </form>
  );
}

export function WeightForm({ connection, onSaved }) {
  const id = useId();
  const initial = String(connection.weight ?? MIN_WEIGHT);
  const [value, setValue] = useState(initial);
  const { submit, saving, error } = useSave();
  const dirty = value !== initial;

  function save(event) {
    const weight = Number(new FormData(event.currentTarget).get("weight"));
    submit(event, async () => {
      const res = await fetch(`/api/providers/${connection.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ weight }),
      });
      if (!res.ok) throw new Error();
      onSaved(weight);
    });
  }

  // Compact, inline: "Weight [ 1 ]" and a save tick that only appears once edited.
  return (
    <form className="flex items-center gap-1" onSubmit={save} title="Connection weight">
      <label htmlFor={id} className="text-[11.5px] text-text-subtle">Weight</label>
      <input
        id={id}
        name="weight"
        type="number"
        required
        min={MIN_WEIGHT}
        max={MAX_WEIGHT}
        step={1}
        value={value}
        onChange={(event) => setValue(event.target.value)}
        disabled={saving}
        className={`focus-ring h-7 w-12 rounded-[7px] border bg-bg-alt px-1.5 text-center font-mono text-[12px] text-text-main focus:outline-none ${error ? "border-rose-500/60" : "border-border"}`}
      />
      {dirty && (
        <button
          type="submit"
          disabled={saving}
          aria-label="Save weight"
          data-tip="Save weight"
          data-tip-pos="bottom"
          className="flex size-7 items-center justify-center rounded-[7px] bg-brand-500 text-white hover:bg-brand-400 disabled:opacity-50"
        >
          <span className={`material-symbols-outlined text-[15px] ${saving ? "animate-spin" : ""}`}>{saving ? "progress_activity" : "check"}</span>
        </button>
      )}
      {error && <span role="alert" className="sr-only">Could not save routing settings.</span>}
    </form>
  );
}
