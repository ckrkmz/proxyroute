import { useEffect, useRef, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import { useTf } from "@/i18n/runtime";
import { accessRequired, costMoney, date, denied, number } from "./format";

export const groupLimit = 25;
const estimateLimit = 100;
const estimateError = "Could not load the estimate.";

function Estimate({ selection, loading, estimate, error, load, locale }) {
  const tf = useTf();
  const scanned = estimate?.scannedRequests;
  return (
    <div className="mt-3 space-y-2 rounded-[8px] border border-border bg-bg-alt p-3">
      <h3 className="font-medium">{"Estimate at today's price"}</h3>
      <p className="text-text-muted">Each page is a separate estimate. Estimates do not change past costs.</p>
      <div role="status">
        {loading && "Calculating estimate…"}
        {estimate && !loading && (
          <div className="space-y-1">
            <p className="font-medium">{estimate.estimatedCost == null || !estimate.estimatedRequests ? "This page cannot be estimated." : costMoney(estimate.estimatedCost, locale)}</p>
            <p>{tf("{estimated} of {scanned} records on this page", { estimated: number(estimate.estimatedRequests, locale), scanned: number(scanned, locale) })}</p>
            {scanned > 0 && <p>{tf("Records {start}–{end}", { start: number(selection.offset + 1, locale), end: number(selection.offset + scanned, locale) })}</p>}
            {scanned === 0 && <p>No records on this page.</p>}
            <p>{tf("Estimated at {date}", { date: date(estimate.estimatedAt, locale) })}</p>
          </div>
        )}
      </div>
      {error && <div className="flex flex-wrap items-center gap-2"><p role="alert">{error}</p><Button variant="secondary" onClick={() => load(selection, selection.offset)}>Try again</Button></div>}
      {!loading && estimate && (
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" disabled={selection.offset === 0} onClick={() => load(selection, Math.max(0, selection.offset - estimateLimit))}>Previous records</Button>
          <Button variant="secondary" disabled={!estimate.hasMore} onClick={() => load(selection, selection.offset + estimateLimit)}>Next records</Button>
        </div>
      )}
    </div>
  );
}

export default function PendingUsage({ page, onPage, locale }) {
  const tf = useTf();
  const [result, setResult] = useState(null);
  const request = useRef(null);
  useEffect(() => () => request.current?.abort(), []);
  const total = page?.totalGroups;
  const offset = page?.offset ?? 0;
  const rows = page?.models ?? [];
  const end = total == null ? null : Math.min(offset + groupLimit, total);

  async function estimatePrice(row, estimateOffset = 0) {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const { provider, model, serviceTier } = row;
    const selection = { provider, model, serviceTier, offset: estimateOffset };
    setResult({ selection, loading: true });
    const params = new URLSearchParams({ provider, model, estimateLimit, estimateOffset });
    if (serviceTier != null) params.set("serviceTier", serviceTier);
    try {
      const response = await fetch("/api/pricing/overview?" + params, { signal: controller.signal, cache: "no-store" });
      if (!response.ok) {
        if (!controller.signal.aborted) setResult({ selection, error: denied(response.status) ? accessRequired : estimateError });
        return;
      }
      const { estimate } = await response.json();
      if (estimate?.provider !== provider || estimate?.model !== model || estimate?.serviceTier !== serviceTier ||
          estimate?.offset !== estimateOffset || estimate?.limit !== estimateLimit) throw new Error();
      if (!controller.signal.aborted) setResult({ selection, estimate });
    } catch {
      if (!controller.signal.aborted) setResult({ selection, error: estimateError });
    }
  }

  return (
    <Card className="min-w-0 space-y-3 text-[13px]">
      <h2 className="text-[15px] font-medium">Requests awaiting a price</h2>
      <p className="text-text-muted">This section covers all stored history, beyond the 30-day model view.</p>
      <dl className="grid grid-cols-2 gap-3">
        <div><dt className="text-text-muted">Requests</dt><dd className="metric-value text-lg">{number(page?.totalRequests, locale)}</dd></div>
        <div><dt className="text-text-muted">Model groups</dt><dd className="metric-value text-lg">{number(total, locale)}</dd></div>
      </dl>
      {total === 0 && <p>No requests are awaiting a price.</p>}
      {end != null && rows.length < end - offset && <p>Some entries on this page cannot be displayed.</p>}
      {!!rows.length && (
        <ul className="space-y-2">
          {rows.map(row => {
            const { provider, model, serviceTier } = row;
            const selection = result?.selection;
            const selected = selection?.provider === provider && selection?.model === model && selection?.serviceTier === serviceTier;
            return (
              <li key={JSON.stringify([provider, model, serviceTier])} className="space-y-2 rounded-[8px] border border-border p-3">
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 max-w-full">
                    <p data-i18n-skip className="wrap-anywhere font-mono font-medium">{model}</p>
                    <p data-i18n-skip className="wrap-anywhere font-mono text-xs text-text-muted">{provider}</p>
                  </div>
                  <Button variant="secondary" className="h-auto min-h-8 whitespace-normal" disabled={selected && result.loading} onClick={() => estimatePrice(row)}>{"Estimate at today's price"}</Button>
                </div>
                <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  <div><dt className="text-text-muted">Service tier</dt><dd data-i18n-skip={serviceTier ? true : undefined} className="wrap-anywhere">{serviceTier ?? "Default"}</dd></div>
                  <div><dt className="text-text-muted">Requests</dt><dd>{number(row.pendingRequests, locale)}</dd></div>
                  <div><dt className="text-text-muted">First use</dt><dd>{date(row.firstUsageAt, locale)}</dd></div>
                  <div><dt className="text-text-muted">Last use</dt><dd>{date(row.lastUsageAt, locale)}</dd></div>
                </dl>
                {selected && <Estimate {...result} load={estimatePrice} locale={locale} />}
              </li>
            );
          })}
        </ul>
      )}
      {total > 0 && (
        <nav aria-label="Pending usage pages" className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" disabled={offset === 0} onClick={() => onPage(Math.max(0, offset - groupLimit))}>Previous</Button>
          <span>{tf("{start}–{end} of {total}", { start: number(offset + 1, locale), end: number(end, locale), total: number(total, locale) })}</span>
          <Button variant="secondary" disabled={end >= total} onClick={() => onPage(offset + groupLimit)}>Next</Button>
        </nav>
      )}
    </Card>
  );
}
