"use client";

import { useEffect, useState } from "react";
import { Button } from "@/shared/components";
import { SettingsCard } from "./SessionSettings";

const status = {
  ok: ["Checked", "text-emerald-600 dark:text-emerald-400"],
  review: ["Review", "text-amber-700 dark:text-amber-400"],
  unknown: ["Unverified", "text-text-muted"],
};

function RecoveryRow({ label, record, overdue }) {
  return <li className="flex flex-wrap justify-between gap-1 py-2">
    <span>{label}</span>
    {!record ? <span className="text-text-muted">No record</span> :
      <span className={record.status === "failed" || overdue ? "text-amber-600" : "text-text-muted"}>
        {record.status === "failed" ? "Failed" : overdue ? "Overdue" : "OK"} · {new Date(record.at).toLocaleString()}
      </span>}
  </li>;
}

export default function SecurityCenter() {
  const [data, setData] = useState(null);
  const [error, setError] = useState("");
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    setData(null);
    fetch("/api/settings/security/overview", { cache: "no-store", signal: controller.signal })
      .then(async response => {
        if (response.status === 401 || response.status === 403) {
          if (!controller.signal.aborted) setError("Sign in as an administrator to run these checks.");
          return;
        }
        if (!response.ok) throw new Error();
        const result = await response.json();
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => { if (!controller.signal.aborted) setError("Security checks unavailable."); });
    return () => controller.abort();
  }, [refresh]);

  const refreshButton = <Button type="button" variant="secondary" disabled={!data && !error}
    onClick={() => setRefresh(n => n + 1)}>Run checks</Button>;
  return <SettingsCard icon="policy" title="Security Center">
    {!data ? <div className="flex items-center justify-between gap-3 text-sm">
      <span role="status">{error || "Checking this installation..."}</span>{refreshButton}
    </div> : <div className="space-y-4 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div role="status">
          <strong>{data.checks.filter(c => c.state === "review").length} to review</strong>
          <span className="text-text-muted"> · {data.checks.filter(c => c.state === "unknown").length} unverified</span>
          <p className="text-xs text-text-muted">{data.publicMode ? "Public API profile" : "Standard profile"} · Checked {new Date(data.checkedAt).toLocaleString()}</p>
        </div>
        {refreshButton}
      </div>
      <ul className="divide-y divide-border border-y border-border">
        {data.checks.map(check => <li className="flex items-start justify-between gap-3 py-2" key={check.name}>
          <div>{check.name}
            {check.state !== "ok" && <p className="text-xs text-text-muted">{check.advice}</p>}
          </div>
          <span className={status[check.state][1]}>{status[check.state][0]}</span>
        </li>)}
      </ul>
      <div>
        <h4 className="font-medium">Administrator activity · Last 24 hours</h4>
        <dl className="mt-2 grid grid-cols-1 gap-2 rounded-lg bg-surface-2 p-3 sm:grid-cols-3">
          {[[data.activity.failures, "Failed checks"], [data.activity.rotations, "Key rotations"],
            [data.activity.transfers, "Exports and restores"]].map(([count, label]) =>
            <div key={label} className="flex flex-row-reverse justify-between gap-1 sm:flex-col-reverse">
              <dt className="text-xs text-text-muted">{label}</dt>
              <dd className="font-mono text-base tabular-nums">{count}</dd>
            </div>)}
        </dl>
      </div>
      <div>
        <h4 className="font-medium">Backup and recovery</h4>
        <ul className="divide-y divide-border">
          <RecoveryRow label="Full backup" record={data.recovery.backup} overdue={data.recovery.overdue} />
          {data.recovery.backup?.keys === "missing" && <li className="py-2 text-xs text-amber-700 dark:text-amber-400">
            The last full backup does not include provider keys. Without a separate copy of them, provider accounts cannot be recovered.
          </li>}
          <RecoveryRow label="Archive verification" record={data.recovery.verification} />
          <RecoveryRow label="Recovery drill (operator report)" record={data.recovery.drill} />
        </ul>
        <p className="text-xs text-text-muted">Local reports are independent. A verification can refer to an older archive. Backup age target: {data.recovery.maxHours} hours.</p>
      </div>
      <div className="space-y-1 text-xs text-text-muted">
        <p>Provider keys: {data.providerMode} {data.providerVersion ? "v" + data.providerVersion : "(version unknown)"} · Credential broker: {data.brokerConfigured ? "configured" : "not configured"}</p>
        <p>Sessions: {data.session.absoluteSeconds / 60} min maximum · {data.session.idleSeconds / 60} min idle · {data.session.reauthSeconds}s for sensitive actions</p>
        <p>Usage retention: {data.retentionDays} days · Audit retention: {data.auditRetentionDays} days · External TLS and firewall rules require independent verification.</p>
      </div>
    </div>}
  </SettingsCard>;
}
