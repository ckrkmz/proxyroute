import { useEffect, useId, useRef, useState } from "react";
import Button from "@/shared/components/Button";
import Input from "@/shared/components/Input";
import Modal, { ConfirmModal } from "@/shared/components/Modal";
import TariffDetails from "./TariffDetails";
import { accessRequired, denied, rateFields } from "./format";

// The shared modal portals its header, body and footer together. Decorate
// that panel so its close button and the confirmation footer share the trap.
function usePricingDialog(opener, fallback) {
  const anchor = useRef(null);
  const titleId = useId();

  useEffect(() => {
    const panel = anchor.current?.closest(".fade-in");
    const title = panel?.querySelector("h2");
    if (!panel || !title) return;
    title.id = titleId;
    panel.setAttribute("role", "dialog");
    panel.setAttribute("aria-modal", "true");
    panel.setAttribute("aria-labelledby", titleId);
    panel.tabIndex = -1;
    panel.querySelector('button[aria-label] .material-symbols-outlined')?.setAttribute("aria-hidden", "true");
    const observer = new MutationObserver(() => {
      panel.querySelector(".animate-spin.material-symbols-outlined")?.setAttribute("aria-hidden", "true");
    });
    observer.observe(panel, { childList: true, subtree: true });
    (panel.querySelector("[data-initial-focus], input") ?? panel.querySelector('button:not([aria-label])') ?? panel).focus();

    function trap(event) {
      if (event.key !== "Tab") return;
      const controls = [...panel.querySelectorAll("button:not(:disabled), input:not(:disabled), summary, a[href]")];
      const first = controls[0];
      const last = controls.at(-1);
      const active = document.activeElement;
      if (!first || !controls.includes(active) || active === (event.shiftKey ? first : last)) {
        event.preventDefault();
        (event.shiftKey ? (last ?? panel) : (first ?? panel)).focus();
      }
    }
    const returnTarget = fallback.current;
    document.addEventListener("keydown", trap);
    return () => {
      observer.disconnect();
      document.removeEventListener("keydown", trap);
      (opener?.isConnected ? opener : returnTarget)?.focus();
    };
  }, [opener, fallback, titleId]);
  return anchor;
}

function decimal(value) {
  if (value == null) return "";
  return value.toLocaleString("en-US", { useGrouping: false, maximumSignificantDigits: 21 });
}

function requestError(status, body, fallback) {
  if (denied(status)) return accessRequired;
  if (body?.code === "audit_unavailable") return "The change did not start because audit recording was unavailable.";
  return fallback;
}

export function PricingEditor({ row, models, locale, opener, fallback, onClose, onSaved, reload }) {
  const isNew = !row.model;
  const id = useId();
  const anchor = usePricingDialog(opener, fallback);
  const [provider, setProvider] = useState(row.provider ?? "");
  const [model, setModel] = useState(row.model ?? "");
  const [values, setValues] = useState(() => Object.fromEntries(Object.keys(rateFields).map(field => [field, decimal((row.currentDefault?.applied?.rates ?? row.rates)?.[field])])));
  const [errors, setErrors] = useState({});
  const [error, setError] = useState(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const existing = isNew ? models.find(entry => entry.provider === provider && entry.model === model) : row;
  const current = existing?.currentDefault?.applied ?? existing;
  const underlying = existing?.currentDefault?.underlying ?? current;
  const duplicate = isNew && existing?.pricing?.source === "user";
  const close = () => { if (!savingRef.current) onClose(); };

  async function save(event) {
    event.preventDefault();
    if (savingRef.current) return;
    const rates = {};
    const fieldErrors = {};
    setError(null);
    if (duplicate) return;
    if (!provider) fieldErrors.provider = "Enter a provider ID.";
    if (!model) fieldErrors.model = "Enter a model ID.";
    for (const [field, raw] of Object.entries(values)) {
      if (raw === "" && field !== "input" && field !== "output") continue;
      if (raw === "") fieldErrors[field] = "Enter a rate.";
      else if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw) || Number(raw) > 1_000_000 || (Number(raw) === 0 && /[1-9]/.test(raw))) {
        fieldErrors[field] = "Enter a decimal from 0 to 1000000 using a period.";
      } else rates[field] = Number(raw);
    }
    setErrors(fieldErrors);
    if (Object.keys(fieldErrors).length) {
      document.getElementById(id + Object.keys(fieldErrors)[0])?.focus();
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      if (isNew) {
        const overview = await reload();
        if (!overview) {
          setError("Could not check for an existing custom price. Try again.");
          return;
        }
        if (overview.models.some(entry => entry.provider === provider && entry.model === model && entry.pricing?.source === "user")) return;
      }
      const response = await fetch("/api/pricing", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [provider]: { [model]: rates } }),
      });
      const body = await response.json().catch(() => null);
      if (!response.ok) setError(requestError(response.status, body, "Could not save the price."));
      else if (!body || typeof body !== "object" || Array.isArray(body)) setError("The price may have been saved. The response could not be read.");
      else onSaved();
    } catch {
      setError("Could not reach the server to save the price.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  function fieldProps(field) {
    return {
      id: id + field,
      disabled: saving,
      "aria-invalid": !!errors[field],
      "aria-describedby": errors[field] ? id + field + "-error" : undefined,
    };
  }
  const errorText = field => errors[field] && <p id={id + field + "-error"} className="text-xs text-rose-700 dark:text-rose-300">{errors[field]}</p>;

  return (
    <Modal isOpen onClose={close} closeOnOverlay={!saving} title={isNew ? "Add custom price" : "Edit price"} size="md">
      <form ref={anchor} onSubmit={save} className="space-y-3 text-[13px]" noValidate>
        {isNew ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <div><Input {...fieldProps("provider")} required label="Provider ID" value={provider} maxLength={200} onChange={e => setProvider(e.target.value)} />{errorText("provider")}</div>
            <div><Input {...fieldProps("model")} required label="Model ID" value={model} maxLength={200} onChange={e => setModel(e.target.value)} />{errorText("model")}</div>
          </div>
        ) : <p data-i18n-skip className="wrap-anywhere font-mono">{provider} / {model}</p>}
        {duplicate && <p role="alert">This model already has a custom price. Edit its existing row.</p>}
        <p className="text-text-muted">Prices are in USD per 1 million tokens.</p>
        <p className="text-text-muted">If a cache rate is empty, requests using that token type have no known cost. An empty reasoning rate uses the output rate.</p>
        {!!(current?.rates?.tiers?.length || underlying?.rates?.tiers?.length) && (
          <p className="font-medium">A custom price uses one flat rate for every context size.</p>
        )}
        <div className="grid grid-cols-2 gap-2">
          {Object.entries(rateFields).map(([field, label]) => (
            <div key={field} className="min-w-0">
              <Input {...fieldProps(field)} inputMode="decimal" label={label} required={field === "input" || field === "output"} value={values[field]} onChange={e => setValues({ ...values, [field]: e.target.value })} />
              {errorText(field)}
            </div>
          ))}
        </div>
        {existing && (
          <div className="rounded-[8px] border border-border p-3">
            <h3 className="mb-1 font-medium">Underlying source price</h3>
            <TariffDetails tariff={underlying} locale={locale} />
          </div>
        )}
        {error && <p role="alert" className="text-rose-700 dark:text-rose-300">{error}</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="ghost" onClick={close} disabled={saving}>Cancel</Button>
          <Button type="submit" disabled={saving || duplicate}>{saving ? "Saving price…" : "Save price"}</Button>
        </div>
      </form>
    </Modal>
  );
}

export function ResetPricing({ row, opener, fallback, onClose, onSaved }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const savingRef = useRef(false);
  const anchor = usePricingDialog(opener, fallback);
  const { provider, model } = row;
  const close = () => { if (!savingRef.current) onClose(); };
  async function reset() {
    if (savingRef.current || !provider || !model) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const params = new URLSearchParams({ provider, model });
      const response = await fetch("/api/pricing?" + params, { method: "DELETE" });
      const body = await response.json().catch(() => null);
      if (!response.ok) setError(requestError(response.status, body, "Could not reset the price."));
      else if (!body || typeof body !== "object" || Array.isArray(body)) setError("The price may have been reset. The response could not be read.");
      else onSaved();
    } catch {
      setError("Could not reach the server to reset the price.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <ConfirmModal
      isOpen
      title="Reset custom price"
      confirmText={saving ? "Resetting price…" : "Reset price"}
      cancelText="Cancel"
      loading={saving}
      message={
        <span ref={anchor} className="block space-y-2 text-[13px]">
          <span className="block">Remove the custom price for this model?</span>
          <span data-i18n-skip className="block wrap-anywhere font-mono">{provider} / {model}</span>
          {error && <span role="alert" className="block text-rose-700 dark:text-rose-300">{error}</span>}
        </span>
      }
      onClose={close}
      onConfirm={reset}
    />
  );
}
