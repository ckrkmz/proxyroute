"use client";

import { useEffect, useState } from "react";
import { Button, ConfirmModal, Input } from "@/shared/components";
import { MAX_LOG_RETENTION_DAYS, MIN_LOG_RETENTION_DAYS } from "@/shared/constants/logStorage";

import { SettingsCard } from "./SessionSettings";

const warning =
  "Debug capture stores prompts and responses. Credentials are masked, but personal information may remain. Bodies are cleared 24 hours after capture ends, or sooner if disk space is critical.";
const pageSize = 20;
// An entry stays "started" when the outcome could not be stored, for example after a crash.
const resultLabels = { started: "Outcome not recorded" };

export default function LogSettings({ settings }) {
  const [until, setUntil] = useState(() =>
    Date.parse(settings.debugBodyLoggingUntil) > Date.now() ? settings.debugBodyLoggingUntil : null,
  );
  const [minutes, setMinutes] = useState(15);
  const [days, setDays] = useState(settings.auditRetentionDays);
  const [confirm, setConfirm] = useState(null);
  const [busy, setBusy] = useState(false);
  const [captureMessage, setCaptureMessage] = useState("");
  const [retentionMessage, setRetentionMessage] = useState("");
  const [auditDays, setAuditDays] = useState(null);
  const [auditMessage, setAuditMessage] = useState("");
  const [filters, setFilters] = useState({});
  const [page, setPage] = useState(1);
  const [revision, reload] = useState(0);
  const [result, setResult] = useState(null);
  const active = Boolean(until);
  const maxDays = settings.logRetentionMaxDays ?? MAX_LOG_RETENTION_DAYS;

  useEffect(() => {
    if (!until) return;
    const timer = setTimeout(() => setUntil(null), Math.max(0, Date.parse(until) - Date.now()));
    return () => clearTimeout(timer);
  }, [until]);

  useEffect(() => {
    const abort = new AbortController();
    const params = new URLSearchParams({ ...filters, page, pageSize });
    fetch("/api/audit-log?" + params, { signal: abort.signal, cache: "no-store" })
      .then(async (r) => {
        if (!r.ok) throw new Error();
        return r.json();
      })
      .then((data) => {
        if (!abort.signal.aborted) setResult(data);
      })
      .catch(() => {
        if (!abort.signal.aborted) setResult({ error: true });
      });
    return () => abort.abort();
  }, [filters, page, revision]);

  async function change(enable) {
    setBusy(true);
    try {
      const r = await fetch("/api/settings/debug-logging", {
        method: enable ? "POST" : "DELETE",
        headers: { "Content-Type": "application/json" },
        body: enable ? JSON.stringify({ minutes }) : undefined,
      });
      if (!r.ok) throw new Error();
      setUntil((await r.json()).debugBodyLoggingUntil);
      setCaptureMessage("");
      reload((v) => v + 1);
    } catch {
      setCaptureMessage("Could not change debug capture.");
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  }

  async function saveDays(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const r = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auditRetentionDays: Number(days) }),
      });
      if (!r.ok) throw new Error();
      setRetentionMessage("Retention saved.");
      reload((v) => v + 1);
    } catch {
      setRetentionMessage("Could not save retention.");
    } finally {
      setBusy(false);
    }
  }

  async function saveAuditDays(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const r = await fetch("/api/audit-log", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retentionDays: Number(auditDays) }),
      });
      if (!r.ok) throw new Error();
      setAuditDays(null);
      setAuditMessage("Audit retention saved.");
      reload((v) => v + 1);
    } catch {
      setAuditMessage("Could not save audit retention.");
    } finally {
      setBusy(false);
    }
  }

  function filter(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const next = {};
    for (const key of ["action", "actor"])
      if (form.get(key).trim()) next[key] = form.get(key).trim();
    for (const key of ["startDate", "endDate"])
      if (form.get(key)) next[key] = new Date(form.get(key)).toISOString();
    setFilters(next);
    setPage(1);
  }

  return (
    <>
      <SettingsCard icon="policy" title="Body logging (debug)">
        <p className="my-2 text-[13px] text-text-muted">{warning}</p>
        <div className="flex flex-wrap items-center justify-between gap-4">
          <p className="text-[13px] font-medium text-text-main" role="status">
            {active ? (
              <>
                Capture ends at <time dateTime={until}>{new Date(until).toLocaleString()}</time>
              </>
            ) : (
              "Capture is off."
            )}
          </p>
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              setConfirm(!active);
            }}
          >
            {!active && (
              <Input
                id="capture-minutes"
                type="number"
                label="Duration (minutes)"
                min={1}
                max={1440}
                required
                value={minutes}
                onChange={(e) => setMinutes(e.target.value === "" ? "" : Number(e.target.value))}
              />
            )}
            <Button type="submit" disabled={busy}>
              {active ? "Stop capture" : "Start capture"}
            </Button>
          </form>
        </div>
        <p role="status" className="text-[13px] text-text-muted">{captureMessage}</p>
        <ConfirmModal
          isOpen={confirm !== null}
          onClose={() => setConfirm(null)}
          onConfirm={() => change(confirm)}
          title={confirm ? "Start capture" : "Stop capture"}
          message={confirm ? warning : "Stop recording new bodies now?"}
          confirmText={confirm ? "Start capture" : "Stop capture"}
          loading={busy}
        />
      </SettingsCard>
      <SettingsCard icon="history" title="Log retention">
        <p id="retention-hint" className="my-2 text-[13px] text-text-muted">
          Applies to usage history and request details. Up to {maxDays} days. The audit log has its own period below.
        </p>
        <form className="my-3 flex flex-wrap items-end gap-3" onSubmit={saveDays}>
          <Input
            id="retention-days"
            name="auditRetentionDays"
            aria-describedby="retention-hint"
            label="Retention (days)"
            type="number"
            required
            min={MIN_LOG_RETENTION_DAYS}
            max={maxDays}
            value={days}
            onChange={(e) => setDays(e.target.value)}
          />
          <Button type="submit" variant="outline" disabled={busy}>
            Save retention
          </Button>
        </form>
        <p role="status" className="text-[13px] text-text-muted">{retentionMessage}</p>
      </SettingsCard>
      <SettingsCard icon="receipt_long" title="Audit log">
        <p id="audit-hint" className="my-2 text-[13px] text-text-muted">
          Records who changed what. Administrators signed in through SSO appear with their email address and identity provider ID.
          {result?.retention && ` Keep entries for ${result.retention.min} to ${result.retention.max} days.`}
        </p>
        {result?.retention && (
          <form className="my-3 flex flex-wrap items-end gap-3" onSubmit={saveAuditDays}>
            <Input
              id="audit-retention-days"
              aria-describedby="audit-hint"
              label="Audit retention (days)"
              type="number"
              required
              min={result.retention.min}
              max={result.retention.max}
              value={auditDays ?? result.retention.days}
              onChange={(e) => setAuditDays(e.target.value)}
            />
            <Button type="submit" variant="outline" disabled={busy}>
              Save audit retention
            </Button>
          </form>
        )}
        <p role="status" className="text-[13px] text-text-muted">{auditMessage}</p>
        <form className="my-3 flex flex-wrap items-end gap-3" onSubmit={filter}>
          <Input id="audit-action" name="action" label="Action" placeholder="key.rotate" />
          <Input id="audit-actor" name="actor" label="Actor" placeholder="name@example.com" />
          <Input id="audit-start" name="startDate" label="From" type="datetime-local" />
          <Input id="audit-end" name="endDate" label="Until" type="datetime-local" />
          <Button type="submit" variant="outline">
            Filter
          </Button>
        </form>
        {result?.error ? (
              <p role="alert" className="text-[13px] text-danger">Could not load audit log.</p>
        ) : !result ? (
          <p role="status" className="text-[13px] text-text-muted">Loading…</p>
        ) : !result.entries.length ? (
          <p className="text-[13px] text-text-muted">No matching events.</p>
        ) : (
          <div className="overflow-x-auto" role="region" aria-labelledby="audit-caption" tabIndex={0}>
            <table className="w-full min-w-max border-collapse text-left text-[12px]">
              <caption id="audit-caption" className="sr-only">
                Audit log
              </caption>
              <thead className="bg-bg-alt text-[12px] font-medium text-text-subtle">
                <tr className="border-b border-border">
                  {[
                    "Time",
                    "Action",
                    "Actor",
                    "Actor ID",
                    "Role",
                    "Target",
                    "Result",
                    "Client IP",
                    "Changed fields",
                  ].map((h) => (
                    <th className="px-3 py-2 font-medium text-text-subtle" scope="col" key={h}>
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-border-subtle">
                {result.entries.map((r) => (
                  <tr className="transition-colors hover:bg-surface-2/50" key={r.id}>
                    {[
                      new Date(r.timestamp).toLocaleString(),
                      r.action,
                      r.actor,
                      r.actorId,
                      r.actorRole,
                      [r.detail.name, r.target].filter(Boolean).join(" · "),
                      resultLabels[r.result] ?? r.result,
                      r.detail.clientIp ? `${r.detail.clientIp} (via ${r.ip})` : r.ip,
                      r.detail.fields?.join(", "),
                    ].map((v, i) => (
                      <td className="px-3 py-2" key={i}>
                        {v || "—"}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="flex items-center justify-center gap-1 px-2 py-4 sm:justify-end">
          <Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((n) => n - 1)}>
            Previous
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!result?.hasNext}
            onClick={() => setPage((n) => n + 1)}
          >
            Next
          </Button>
        </div>
      </SettingsCard>
    </>
  );
}
