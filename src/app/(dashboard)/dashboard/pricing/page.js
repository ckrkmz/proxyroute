"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import PropTypes from "prop-types";
import Button from "@/shared/components/Button";
import Modal from "@/shared/components/Modal";
import Input from "@/shared/components/Input";
import SegmentedControl from "@/shared/components/SegmentedControl";
import ProviderIcon from "@/shared/components/ProviderIcon";
import { getProviderIconSrc } from "@/shared/utils/providerIcon";
import { cn } from "@/shared/utils/cn";
import { useTf } from "@/i18n/runtime";
import { useDashboardRole } from "@/shared/hooks/useDashboardRole";
import ModelDiscoveryPanel from "./ModelDiscoveryPanel";

const FIELDS = [
  { key: "input", label: "Input", hint: "per 1M prompt tokens" },
  { key: "output", label: "Output", hint: "per 1M completion tokens (incl. reasoning)" },
  { key: "cached", label: "Cache read", hint: "per 1M cached prompt tokens" },
  { key: "cache_creation", label: "Cache write", hint: "per 1M cache-write tokens" },
];

const SOURCE = {
  user: { label: "Custom", tone: "bg-brand-500/15 text-brand-300 border-brand-500/25" },
  "models.dev": { label: "models.dev", tone: "bg-emerald-500/12 text-emerald-300 border-emerald-500/20" },
  snapshot: { label: "Bundled", tone: "bg-indigo-500/15 text-indigo-300 border-indigo-500/20" },
  default: { label: "Built-in", tone: "bg-surface-2 text-text-muted border-border" },
  none: { label: "Unpriced", tone: "bg-rose-500/12 text-rose-300 border-rose-500/25" },
};

const FILTERS = [
  { value: "all", label: "All models" },
  { value: "unpriced", label: "Unpriced" },
  { value: "custom", label: "Custom" },
];

const fmtRate = (v) => (v == null ? "—" : `$${Number(v) < 0.1 && Number(v) > 0 ? Number(v).toFixed(3) : Number(v).toFixed(2)}`);
const fmtMoney = (v) => `$${(Number(v) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const compact = (n) => {
  const x = Number(n) || 0;
  if (x >= 1e9) return `${(x / 1e9).toFixed(1)}B`;
  if (x >= 1e6) return `${(x / 1e6).toFixed(1)}M`;
  if (x >= 1e3) return `${(x / 1e3).toFixed(1)}K`;
  return String(x);
};
const when = (ts) => {
  if (!ts) return "never";
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? String(ts) : d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
};

function sourceOf(row) {
  if (!row.rates) return "none";
  return row.pricing?.source || "default";
}

function SourceBadge({ row }) {
  const key = sourceOf(row);
  const s = SOURCE[key] || SOURCE.default;
  const detail =
    key === "models.dev" || key === "snapshot"
      ? `${row.pricing.ref}${row.pricing.kind === "vendor" && row.pricing.ref?.split("/")[0] !== row.provider ? " · vendor list price" : ""}`
      : key === "user"
        ? `set ${row.pricing.updatedAt ? when(row.pricing.updatedAt) : "earlier"}`
        : key === "default"
          ? "hand-written table"
          : "cost recorded as $0";
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={cn("w-fit rounded-[5px] border px-1.5 py-px text-[11px] font-medium", s.tone)}>{s.label}</span>
      <span className="truncate font-mono text-[10.5px] text-text-subtle" title={detail}>{detail}</span>
    </span>
  );
}

SourceBadge.propTypes = { row: PropTypes.object.isRequired };

function Kpi({ label, value, sub, tone }) {
  return (
    <div className="flex min-w-0 flex-col rounded-[10px] border border-border bg-surface p-4">
      <span className="text-[13px] text-text-main">{label}</span>
      <span className={cn("metric-value mt-3 text-[24px] leading-none", tone || "text-text-main")}>{value}</span>
      <span className="mt-1.5 text-[11px] text-text-subtle">{sub}</span>
    </div>
  );
}

Kpi.propTypes = { label: PropTypes.string, value: PropTypes.node, sub: PropTypes.node, tone: PropTypes.string };

function EditPricingModal({ row, onClose, onSaved }) {
  const isNew = !row.model;
  const [provider, setProvider] = useState(row.provider || "");
  const [model, setModel] = useState(row.model || "");
  const [values, setValues] = useState(() =>
    Object.fromEntries(FIELDS.map((f) => [f.key, row.rates?.[f.key] != null ? String(row.rates[f.key]) : ""])),
  );
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);

  const save = async () => {
    setError("");
    const rates = {};
    for (const f of FIELDS) {
      const raw = values[f.key].trim();
      if (raw === "") continue;
      const n = Number(raw);
      if (!Number.isFinite(n) || n < 0) {
        setError(`${f.label} must be a non-negative number`);
        return;
      }
      rates[f.key] = n;
    }
    if (rates.input == null || rates.output == null) {
      setError("Input and output rates are required");
      return;
    }
    if (!provider.trim() || !model.trim()) {
      setError("Provider and model are required");
      return;
    }
    setSaving(true);
    try {
      const res = await fetch("/api/pricing", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ [provider.trim()]: { [model.trim()]: rates } }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        setError(body.error || "Could not save pricing");
        return;
      }
      onSaved();
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      title={isNew ? "Add custom price" : "Custom price"}
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
          <Button onClick={save} loading={saving}>Save price</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {isNew ? (
          <div className="grid grid-cols-2 gap-3">
            <Input label="Provider id" placeholder="codex" value={provider} onChange={(e) => setProvider(e.target.value)} />
            <Input label="Model id" placeholder="gpt-6.2-astra" value={model} onChange={(e) => setModel(e.target.value)} />
          </div>
        ) : (
          <div className="flex items-center gap-2 rounded-[8px] border border-border bg-bg-alt px-3 py-2">
            <span className="rounded-[4px] border border-border bg-surface-2 px-1 py-px font-mono text-[10.5px] text-text-subtle">{row.provider}</span>
            <span className="truncate font-mono text-[12.5px] text-text-main">{row.model}</span>
          </div>
        )}
        <p className="text-[12.5px] text-text-muted text-pretty">
          A custom price wins over models.dev for this provider + model. USD per 1M tokens; leave cache rates empty to bill them at the input rate.
        </p>
        <div className="grid grid-cols-2 gap-3">
          {FIELDS.map((f) => (
            <Input
              key={f.key}
              label={f.label}
              hint={f.hint}
              inputMode="decimal"
              leading="$"
              placeholder="0.00"
              value={values[f.key]}
              onChange={(e) => setValues((v) => ({ ...v, [f.key]: e.target.value }))}
            />
          ))}
        </div>
        {error && <p role="alert" className="text-[12.5px] text-rose-400">{error}</p>}
      </div>
    </Modal>
  );
}

EditPricingModal.propTypes = { row: PropTypes.object.isRequired, onClose: PropTypes.func, onSaved: PropTypes.func };

export default function PricingPage() {
  const tf = useTf();
  const isAdmin = useDashboardRole()?.role === "admin";
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState("");
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const [editing, setEditing] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMessage, setSyncMessage] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/pricing/overview", { cache: "no-store" });
      if (!res.ok) throw new Error();
      setData(await res.json());
      setLoadError("");
    } catch {
      setLoadError("Could not load pricing");
    }
  }, []);

  useEffect(() => {
    let alive = true;
    fetch("/api/pricing/overview", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d) => alive && setData(d))
      .catch(() => alive && setLoadError("Could not load pricing"));
    return () => {
      alive = false;
    };
  }, []);

  const syncNow = async () => {
    setSyncing(true);
    setSyncMessage("");
    try {
      const res = await fetch("/api/models/catalog-sync", { method: "POST" });
      const body = await res.json().catch(() => ({}));
      setSyncMessage(
        res.ok
          ? body.result?.status === "unchanged"
            ? "Already up to date"
            : `Updated · ${body.result?.pricedModels ?? "?"} priced models`
          : body.error || "Sync failed",
      );
      await load();
    } finally {
      setSyncing(false);
    }
  };

  const reset = async (row) => {
    await fetch(`/api/pricing?provider=${encodeURIComponent(row.provider)}&model=${encodeURIComponent(row.model)}`, { method: "DELETE" });
    await load();
  };

  const models = useMemo(() => data?.models || [], [data]);
  const stats = useMemo(() => {
    const unpriced = models.filter((m) => !m.rates && m.requests > 0);
    return {
      inUse: models.filter((m) => m.requests > 0).length,
      catalog: models.filter((m) => ["models.dev", "snapshot"].includes(m.pricing?.source) && m.rates).length,
      custom: models.filter((m) => m.pricing?.source === "user").length,
      unpriced: unpriced.length,
    };
  }, [models]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return models.filter((m) => {
      if (filter === "unpriced" && m.rates) return false;
      if (filter === "custom" && m.pricing?.source !== "user") return false;
      return !q || `${m.provider} ${m.model}`.toLowerCase().includes(q);
    });
  }, [models, filter, query]);

  const catalog = data?.catalog;
  const live = catalog?.live;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Source status */}
      <div className="flex flex-col gap-3 rounded-[10px] border border-border bg-surface p-4 sm:flex-row sm:items-center">
        <span className={cn("flex size-9 shrink-0 items-center justify-center rounded-[9px] border border-border", live ? "text-emerald-300" : "text-brand-300")}>
          <span className="material-symbols-outlined text-[19px]">{live ? "cloud_done" : "inventory_2"}</span>
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[14px] font-medium text-text-main">
            {live ? "Prices sync daily from models.dev" : "Using bundled prices"}
          </p>
          <p className="mt-0.5 text-[12.5px] text-text-muted text-pretty">
            {live
              ? tf("Last synced {when} · {count} providers. Vendor list prices match LiteLLM and OpenRouter.", { when: when(live.syncedAt), count: live.providers })
              : tf("Snapshot from {when}. The server has not synced models.dev yet{error}.", {
                  when: catalog?.snapshot?.syncedAt || "—",
                  error: catalog?.lastError ? ` (${catalog.lastError})` : "",
                })}
            {" "}Subscription providers (Codex, Claude Code, Copilot, Kiro …) are estimated at the model vendor&apos;s list price.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {syncMessage && <span className="text-[12px] text-text-subtle">{syncMessage}</span>}
          <Button variant="secondary" icon="sync" onClick={syncNow} loading={syncing}>
            Sync now
          </Button>
        </div>
      </div>

      {isAdmin && <ModelDiscoveryPanel />}

      <div className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        <Kpi label="Models in use" value={stats.inUse} sub={tf("last {days} days", { days: data?.days ?? 30 })} />
        <Kpi label="Priced from catalog" value={stats.catalog} sub="models.dev / bundled" tone="text-emerald-300" />
        <Kpi label="Custom prices" value={stats.custom} sub="override the catalog" tone="text-brand-300" />
        <Kpi
          label="Unpriced"
          value={stats.unpriced}
          sub={stats.unpriced ? "recorded at $0 — add a price" : "everything is priced"}
          tone={stats.unpriced ? "text-rose-400" : "text-text-main"}
        />
      </div>

      <section className="flex min-w-0 flex-col rounded-[10px] border border-border bg-surface">
        <div className="flex flex-col gap-3 px-4 pt-3 sm:flex-row sm:items-end sm:justify-between">
          <SegmentedControl variant="underline" options={FILTERS} value={filter} onChange={setFilter} className="border-b-0" />
          <div className="flex items-center gap-2 pb-2">
            <div className="relative">
              <span className="material-symbols-outlined pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[16px] text-text-subtle">search</span>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter models…"
                aria-label="Filter models"
                className="focus-ring h-8 w-56 rounded-[8px] border border-border bg-bg-alt pl-8 pr-2 text-[13px] text-text-main placeholder:text-text-subtle focus:outline-none"
              />
            </div>
            <Button variant="secondary" icon="add" onClick={() => setEditing({})}>Custom price</Button>
          </div>
        </div>

        <div className="overflow-x-auto border-t border-border">
          {loadError ? (
            <p role="alert" className="px-4 py-10 text-center text-[13px] text-rose-400">{loadError}</p>
          ) : !data ? (
            <div className="space-y-2 p-4">{Array.from({ length: 5 }, (_, i) => <div key={i} className="skeleton h-10 w-full" />)}</div>
          ) : rows.length === 0 ? (
            <p className="px-4 py-10 text-center text-[13px] text-text-subtle">
              {models.length ? "No models match this filter." : "No traffic in the last 30 days yet."}
            </p>
          ) : (
            <table className="w-full min-w-[960px] border-separate border-spacing-0 text-left">
              <thead>
                <tr className="[&>th]:bg-surface-2/50 [&>th]:px-3 [&>th]:py-2 [&>th]:text-[12px] [&>th]:font-normal [&>th]:text-text-subtle">
                  <th className="pl-4">Model</th>
                  <th>Source</th>
                  {FIELDS.map((f) => (
                    <th key={f.key} className="text-right">{f.label}</th>
                  ))}
                  <th className="text-right">Requests</th>
                  <th className="text-right">Est. cost</th>
                  <th className="pr-4 text-right"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const tier = row.rates?.tiers?.[0];
                  return (
                    <tr key={`${row.provider}/${row.model}`} className="group [&>td]:border-b [&>td]:border-dashed [&>td]:border-border [&>td]:px-3 [&>td]:py-2.5 hover:[&>td]:bg-surface-2/40">
                      <td className="pl-4">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-border bg-surface-2">
                            <ProviderIcon src={getProviderIconSrc(row.provider)} alt={row.provider} size={15} className="rounded object-contain" fallbackText={row.provider.slice(0, 2).toUpperCase()} />
                          </span>
                          <div className="min-w-0">
                            <p className="max-w-[260px] truncate font-mono text-[12.5px] text-text-main" title={row.model}>{row.model}</p>
                            <p className="font-mono text-[10.5px] text-text-subtle">{row.provider}</p>
                          </div>
                        </div>
                      </td>
                      <td className="max-w-[220px]"><SourceBadge row={row} /></td>
                      {FIELDS.map((f) => (
                        <td key={f.key} className="metric-value whitespace-nowrap text-right text-[12.5px] text-text-main">
                          {row.rates ? fmtRate(row.rates[f.key] ?? (f.key === "cached" || f.key === "cache_creation" ? row.rates.input : undefined)) : "—"}
                          {f.key === "input" && tier && (
                            <span className="ml-1 rounded-[4px] bg-surface-2 px-1 text-[10px] text-text-subtle" title={tf("Above {tokens} prompt tokens: ${input} in / ${output} out", { tokens: compact(tier.above), input: tier.input, output: tier.output })}>
                              &gt;{compact(tier.above)}
                            </span>
                          )}
                        </td>
                      ))}
                      <td className="metric-value text-right text-[12.5px] text-text-muted">{row.requests.toLocaleString("en-US")}</td>
                      <td className="metric-value text-right text-[12.5px] text-text-main">{fmtMoney(row.cost)}</td>
                      <td className="pr-4">
                        <div className="flex justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() => setEditing(row)}
                            data-tip={row.pricing?.source === "user" ? "Edit custom price" : "Set custom price"}
                            data-tip-pos="bottom"
                            aria-label="Edit price"
                            className="flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface text-text-muted hover:bg-surface-2 hover:text-text-main"
                          >
                            <span className="material-symbols-outlined text-[15px]">edit</span>
                          </button>
                          {row.pricing?.source === "user" && (
                            <button
                              type="button"
                              onClick={() => reset(row)}
                              data-tip="Back to catalog price"
                              data-tip-pos="bottom"
                              aria-label="Reset price"
                              className="flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface text-text-muted hover:border-rose-500/40 hover:bg-rose-500/10 hover:text-rose-400"
                            >
                              <span className="material-symbols-outlined text-[15px]">restart_alt</span>
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
        <p className="px-4 py-2.5 text-[11.5px] text-text-subtle text-pretty">
          USD per 1M tokens. Reasoning tokens are billed as output. Costs are frozen when a request is recorded; a new price applies to new requests only. Est. cost is the recorded total for the last {data?.days ?? 30} days.
        </p>
      </section>

      {editing && (
        <EditPricingModal
          row={editing}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            load();
          }}
        />
      )}
    </div>
  );
}
