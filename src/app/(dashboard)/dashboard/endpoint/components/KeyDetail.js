import { useEffect, useState } from "react";
import { Button, Toggle, Tooltip } from "@/shared/components";
import { getCurrentLocale, translate } from "@/i18n/runtime";
import { useDashboardKeyAuth } from "@/shared/components/DashboardKeyAuth";
import { KeyEditButton, KeyEditForm } from "./KeyOwnership";
import KeyAccessControls from "./KeyAccessControls";
import KeyAccounts from "./KeyAccounts";
import KeyExpiry from "./KeyExpiry";
import KeyRequestQuotas from "./KeyRequestQuotas";
import KeySection from "./KeySection";

function IconButton({ label, icon, danger, ...props }) {
  return (
    <Tooltip text={label}>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        icon={icon}
        aria-label={translate(label)}
        className={`size-9 p-0 ${danger ? "text-danger hover:bg-danger/10 hover:text-danger" : ""}`}
        {...props}
      />
    </Tooltip>
  );
}

function Usage({ rows, id }) {
  const row = Array.isArray(rows) && rows.find((item) => item.id === id);
  const locale = getCurrentLocale();
  const metrics = row && [
    ["Requests", row.requests.toLocaleString(locale)],
    ["Tokens", row.tokens.toLocaleString(locale)],
    [
      "Estimated cost",
      row.cost.toLocaleString(locale, { style: "currency", currency: "USD", maximumFractionDigits: 6 }),
    ],
    ["Error rate", row.errorRate.toLocaleString(locale, { style: "percent", maximumFractionDigits: 2 })],
  ];

  return (
    <KeySection
      icon="monitoring"
      title="Usage (last 7 days)"
      description="Requests, tokens, cost and errors."
    >
      {metrics ? (
        <dl className="grid grid-cols-2 gap-2 xl:grid-cols-4">
          {metrics.map(([label, value]) => (
            <div key={label} className="min-w-0 rounded-[8px] border border-border bg-bg-alt px-3 py-2.5">
              <dt className="text-[12.5px] text-text-main">{label}</dt>
              <dd className={`metric-value mt-2 truncate text-[20px] leading-none ${label === "Error rate" && row.errorRate > 0.05 ? "text-rose-400" : "text-text-main"}`} title={value}>
                {value}
              </dd>
              <span className="mt-1.5 block text-[11px] text-text-subtle">last 7 days</span>
            </div>
          ))}
        </dl>
      ) : (
        <p role="status" className="text-[13px] text-text-muted">
          {rows === false
            ? "Could not load usage"
            : rows === null
              ? "Loading"
              : "No usage in this period"}
        </p>
      )}
    </KeySection>
  );
}

export default function KeyDetail({
  apiKey,
  onSaved,
  connections,
  reloadConnections,
  isAdmin,
  usage,
  now,
  windows,
  reloadQuotas,
  copied,
  copy,
  onToggle,
  rotating,
  onRotate,
  onDelete,
  onAccess,
  onRestrict,
}) {
  const withStepUp = useDashboardKeyAuth();
  const [revealed, setRevealed] = useState(null);
  const [keyError, setKeyError] = useState("");
  const [revealing, setRevealing] = useState(false);
  const showing = revealed?.keyVersion === apiKey.keyVersion && Boolean(revealed?.key);

  useEffect(() => {
    if (!revealed) return;
    const timer = setTimeout(() => setRevealed(null), 30_000);
    return () => clearTimeout(timer);
  }, [revealed]);

  async function reveal(copyOnly = false) {
    if (showing) {
      if (copyOnly) copy(revealed.key, apiKey.id);
      else setRevealed(null);
      return;
    }
    setKeyError("");
    setRevealing(true);
    try {
      const res = await withStepUp(() => fetch(`/api/keys/${encodeURIComponent(apiKey.id)}/reveal`, {
        method: "POST",
        cache: "no-store",
      }));
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.key) {
        setKeyError(data.error || "Could not reveal key");
        return;
      }
      if (data.keyVersion !== apiKey.keyVersion) {
        onSaved({ keyVersion: data.keyVersion });
      }
      setRevealed(data);
      if (copyOnly) copy(data.key, apiKey.id);
    } catch {
      setKeyError("Could not reveal key");
    } finally {
      setRevealing(false);
    }
  }
  const [editing, setEditing] = useState(false);
  return (
    <div className="min-w-0 space-y-3">
      <header className="rounded-[10px] border border-border bg-surface p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1">
              <h3 data-i18n-skip className="min-w-0 break-all text-[15px] font-medium">
                {apiKey.name}
              </h3>
              {!editing && <KeyEditButton apiKey={apiKey} onEdit={() => setEditing(true)} />}
            </div>
            <p data-i18n-skip className="break-words text-[13px] text-text-muted">
              {[apiKey.owner, apiKey.project, apiKey.description].filter(Boolean).join(" · ")}
            </p>
            <p className="mt-1 text-xs text-text-muted">
              <span>Created</span>{" "}
              <time dateTime={apiKey.createdAt}>
                {new Date(apiKey.createdAt).toLocaleDateString(getCurrentLocale())}
              </time>
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <Toggle
              checked={apiKey.isActive ?? true}
              size="sm"
              className="me-2"
              aria-label={translate(apiKey.isActive === false ? "Resume key" : "Pause key")}
              onChange={(checked) => onToggle(apiKey, checked)}
            />
            <IconButton
              label="Rotate key"
              icon="autorenew"
              disabled={rotating}
              onClick={() => onRotate(apiKey)}
            />
            <IconButton
              label="Delete API Key"
              icon="delete"
              danger
              onClick={() => onDelete(apiKey.id)}
            />
          </div>
        </div>
        {editing && <KeyEditForm apiKey={apiKey} onSaved={onSaved} onClose={() => setEditing(false)} />}
        <div className="mt-4 flex items-center gap-1 rounded-[8px] border border-border bg-bg px-3 py-1">
          <code className="min-w-0 flex-1 break-all text-xs">
            {showing ? revealed.key : "••••••••"}
          </code>
          <IconButton
            label={showing ? "Hide key" : "Show key"}
            icon={showing ? "visibility_off" : "visibility"}
            disabled={revealing}
            onClick={() => reveal()}
          />
          <IconButton
            label="Copy"
            icon={copied === apiKey.id ? "check" : "content_copy"}
            disabled={revealing}
            onClick={() => reveal(true)}
          />
        </div>
        {keyError && <p role="alert" className="mt-2 text-xs text-danger">{keyError}</p>}
      </header>
      {isAdmin && <Usage rows={usage} id={apiKey.id} />}
      <KeyAccounts
        apiKey={apiKey}
        connections={connections}
        reload={reloadConnections}
        onSaved={onSaved}
      />
      <KeyAccessControls
        apiKey={apiKey}
        onSaved={onSaved}
        onChange={(access) => onAccess(apiKey.id, access)}
        onRequestRestrict={() => onRestrict(apiKey)}
      />
      <KeyRequestQuotas keyId={apiKey.id} windows={windows} reload={reloadQuotas} onSaved={onSaved} />
      <KeyExpiry
        now={now}
        keyId={apiKey.id}
        expiresAt={apiKey.expiresAt}
        onSaved={(expiresAt) => onSaved({ expiresAt })}
      />
    </div>
  );
}
