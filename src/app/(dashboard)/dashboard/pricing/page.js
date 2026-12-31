"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import { getCurrentLocale, useTf } from "@/i18n/runtime";
import { useDashboardRole } from "@/shared/hooks/useDashboardRole";
import ModelDiscoveryPanel from "./ModelDiscoveryPanel";
import SourcesPanel, { syncNotice } from "./SourcesPanel";
import ModelsTable from "./ModelsTable";
import PendingUsage, { groupLimit } from "./PendingUsage";
import { PricingEditor, ResetPricing } from "./PricingEditor";
import { accessRequired, denied } from "./format";

export default function PricingPage() {
  useTf();
  const locale = getCurrentLocale();
  const isAdmin = useDashboardRole()?.role === "admin";
  const [data, setData] = useState(null);
  const [failure, setFailure] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [notice, setNotice] = useState(null);
  const [dialog, setDialog] = useState(null);
  const [estimateRevision, setEstimateRevision] = useState(0);
  const loadRequest = useRef(null);
  const displayedOffset = useRef(0);
  const requestedOffset = useRef(0);
  const syncLock = useRef(false);
  const addButton = useRef(null);
  const resetOpener = useRef(null);

  const load = useCallback(async (offset = displayedOffset.current) => {
    loadRequest.current?.abort();
    const controller = new AbortController();
    loadRequest.current = controller;
    requestedOffset.current = offset;
    try {
      let pageOffset = offset;
      while (!controller.signal.aborted) {
        const query = new URLSearchParams({ limit: groupLimit, offset: pageOffset });
        const response = await fetch("/api/pricing/overview?" + query, { cache: "no-store", signal: controller.signal });
        if (!response.ok) {
          if (controller.signal.aborted) return;
          if (denied(response.status)) {
            setData(null);
            setFailure("denied");
          } else setFailure("load");
          return;
        }
        const overview = await response.json();
        if (controller.signal.aborted) return;
        if (!Array.isArray(overview?.models)) throw new Error();
        const total = overview.pending?.totalGroups;
        const lastOffset = total > 0 ? Math.floor((total - 1) / groupLimit) * groupLimit : 0;
        if (total != null && pageOffset > lastOffset) {
          pageOffset = lastOffset;
          requestedOffset.current = lastOffset;
        } else {
          displayedOffset.current = overview.pending?.offset ?? pageOffset;
          setFailure(null);
          setData(overview);
          return overview;
        }
      }
    } catch {
      if (!controller.signal.aborted) setFailure("load");
    }
  }, []);

  useEffect(() => {
    let active = true;
    queueMicrotask(() => { if (active) load(); });
    return () => {
      active = false;
      loadRequest.current?.abort();
    };
  }, [load]);

  useEffect(() => {
    const opener = resetOpener.current;
    resetOpener.current = null;
    if (opener && !opener.isConnected && document.activeElement === document.body) addButton.current?.focus();
  }, [data]);

  const refresh = () => {
    setEstimateRevision(revision => revision + 1);
    return load();
  };
  async function sync() {
    if (syncLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    setNotice(null);
    try {
      const response = await fetch("/api/models/catalog-sync", { method: "POST" });
      const body = await response.json().catch(() => undefined);
      setNotice(syncNotice(response.status, body));
    } catch {
      setNotice(syncNotice());
    } finally {
      await refresh();
      setSyncing(false);
      syncLock.current = false;
    }
  }

  const close = () => setDialog(null);
  const saved = () => {
    if (dialog?.reset) resetOpener.current = dialog.opener;
    close();
    refresh();
  };
  const dialogProps = dialog && { ...dialog, fallback: addButton, locale, onSaved: saved, onClose: close };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      {(data || notice) && <SourcesPanel catalog={data?.catalog} syncing={syncing} onSync={sync} notice={notice} locale={locale} showCatalog={!!data} />}
      {failure && (
        <Card className="flex flex-wrap items-center gap-3">
          <p role="alert">{failure === "denied" ? accessRequired : data ? "Could not refresh pricing. The displayed data may be out of date." : "Could not load pricing."}</p>
          <Button variant="secondary" onClick={() => { setFailure(null); load(requestedOffset.current); }}>Try again</Button>
        </Card>
      )}
      {!data && !failure && (
        <Card role="status" aria-label="Loading pricing…" className="space-y-3">
          {Array.from({ length: 5 }, (_, index) => <div key={index} className="skeleton h-10 w-full" />)}
        </Card>
      )}
      {data && (
        <>
          {isAdmin && <ModelDiscoveryPanel />}
          <ModelsTable
            models={data.models}
            locale={locale}
            onEdit={(row, opener) => setDialog({ row, opener })}
            onReset={(row, opener) => setDialog({ row, opener, reset: true })}
            addButton={<Button ref={addButton} variant="secondary" className="h-auto min-h-8 whitespace-normal" onClick={event => setDialog({ row: {}, opener: event.currentTarget })}>Add custom price</Button>}
          />
          <PendingUsage key={estimateRevision + ":" + data.pending?.offset} page={data.pending} onPage={load} locale={locale} />
        </>
      )}
      {dialog && (dialog.reset ? <ResetPricing {...dialogProps} /> : <PricingEditor {...dialogProps} models={data?.models ?? []} reload={load} />)}
    </div>
  );
}
