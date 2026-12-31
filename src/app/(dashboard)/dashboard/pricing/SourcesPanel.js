import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import { useTf } from "@/i18n/runtime";
import { accessRequired, date, denied, money, number, rateFields, sourceNames } from "./format";

const sources = ["litellm", "models.dev"];
const statuses = {
  idle: ["Not started", "default"],
  ok: ["Verified", "success"],
  updated: ["Updated", "success"],
  unchanged: ["Unchanged", "success"],
  "not-modified": ["Unchanged", "success"],
  degraded: ["Reduced coverage", "warning"],
  error: ["Check failed", "error"],
};
const errors = {
  timeout: "The source took too long to respond.",
  network: "The source could not be reached.",
  http: "The source returned an HTTP error.",
  "invalid-data": "The source returned invalid data.",
  parse: "The source response could not be read.",
  validation: "The source data failed validation.",
  storage: "The source data could not be saved.",
  error: "The source check failed.",
};

export function syncNotice(status, body) {
  const result = body?.result;
  if (denied(status)) return { key: accessRequired, tone: "error" };
  if (status === 200 && result?.status === "updated") {
    return { key: "Pricing sources updated.", tone: "success", count: result.pricedModels };
  }
  if (status === 200 && result?.status === "unchanged") {
    return { key: "Pricing sources are up to date.", tone: "success", count: result.pricedModels };
  }
  if (status === 503 && body?.code === "audit_unavailable") {
    return { key: "The pricing refresh did not start because audit recording was unavailable.", tone: "error" };
  }
  if (status === 503 && result?.status === "partial") {
    return { key: "Pricing sources were refreshed only in part.", tone: "warning", sources: result.sources };
  }
  if (status === 503 && result === null) {
    return { key: "Neither pricing source could be verified.", tone: "error" };
  }
  return { key: "The pricing refresh result is unknown.", tone: "warning" };
}

function SourceCard({ name, source, locale }) {
  const tf = useTf();
  const reduced = source?.status === "degraded" || !!source?.coverageLoss;
  const stale = source?.warning === "not-verified-24h";
  const [label, tone] = source?.running ? ["Checking now", "info"]
    : statuses[source?.status] ?? ["Unknown", "default"];
  const lastError = source?.lastError;
  const loss = source?.coverageLoss;
  return (
    <Card.Section className="space-y-2 text-[13px]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">{name}</h3>
        <Badge variant={stale || (reduced && tone === "success") ? "warning" : tone}>{label}</Badge>
      </div>
      {stale && <p><Badge variant="warning">{source.lastVerifiedAt ? "Not verified for 24 hours" : "Never verified"}</Badge></p>}
      <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
        {[
          ["Last checked", source?.lastCheckedAt],
          ["Last verified", source?.lastVerifiedAt],
          ["Last changed", source?.lastChangedAt],
          ["Next retry", source?.retryAt],
        ].map(([title, value]) => (
          <div key={title}><dt className="text-text-muted">{title}</dt><dd>{date(value, locale)}</dd></div>
        ))}
      </dl>
      {lastError && (
        <p className="text-rose-700 dark:text-rose-300">
          {/^(http-)\d{3}$/.test(lastError) ? tf("The source returned HTTP {status}.", { status: lastError.slice(5) }) : errors[lastError] ?? errors.error}
        </p>
      )}
      {reduced && <p>Some records are missing or incomplete. The last valid prices are kept for affected records.</p>}
      {loss && (
        <dl className="grid grid-cols-2 gap-x-3 gap-y-2">
          {[
            ["Missing records", number(loss.missing, locale)],
            ["Incomplete records", number(loss.incomplete, locale)],
            ["Missing capabilities", number(loss.capabilitiesMissing, locale)],
            ["Widespread coverage loss", loss.bulk == null ? "Unknown" : loss.bulk ? "Yes" : "No"],
          ].map(([title, value]) => (
            <div key={title}><dt className="text-text-muted">{title}</dt><dd>{value}</dd></div>
          ))}
        </dl>
      )}
    </Card.Section>
  );
}

function Conflicts({ conflicts, locale }) {
  const tf = useTf();
  const count = conflicts?.count;
  const details = conflicts?.details ?? [];
  if (count == null) return <p>Price differences between sources are unknown.</p>;
  if (!count) return <p>No price differences between sources.</p>;
  return (
    <details className="space-y-2">
      <summary className="focus-ring cursor-pointer rounded font-medium">
        {tf("Price differences between sources: {count}", { count: number(count, locale) })}
      </summary>
      {count > details.length && <p>{tf("Showing {shown} of {count} price differences.", { shown: number(details.length, locale), count: number(count, locale) })}</p>}
      <ul className="space-y-2">
        {details.map(({ provider, model, fields, values }) => (
          <li key={JSON.stringify([provider, model])} className="rounded-[8px] border border-border p-3">
            <p data-i18n-skip className="wrap-anywhere font-mono">{provider} / {model}</p>
            <dl className="mt-1 space-y-1">
              {fields.map(field => (
                <div key={field}>
                  <dt className="font-medium">{rateFields[field] ?? (field === "tiers" ? "Context tiers" : "Service tiers")}</dt>
                  <dd className="flex flex-wrap gap-x-3">
                    {values?.[field] ? sources.map(source => (
                      <span key={source}>{sourceNames[source]} {money(values[field][source], locale)}</span>
                    )) : <span>Values differ.</span>}
                  </dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ul>
    </details>
  );
}

export default function SourcesPanel({ catalog, syncing, onSync, notice, locale, showCatalog }) {
  const tf = useTf();
  return (
    <Card className="min-w-0 space-y-3 text-[13px]">
      {showCatalog && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-[15px] font-medium">Pricing sources</h2>
            <Button variant="secondary" onClick={onSync} disabled={syncing}>
              {syncing ? "Refreshing prices…" : "Sync now"}
            </Button>
          </div>
          <p className="text-text-muted">
            {catalog?.scheduled === false ? "Automatic sync is off. You can still sync manually."
              : catalog?.scheduled === true ? "Automatic sync is on." : "Automatic sync status is unknown."}
          </p>
        </>
      )}
      <div role="status" aria-atomic="true">
        {notice && (
          <div className="space-y-1">
            <Badge variant={notice.tone}>{notice.key}</Badge>
            {notice.count != null && <p>{tf("Priced models: {count}", { count: number(notice.count, locale) })}</p>}
            {notice.sources && (
              <ul>
                {sources.map(source => {
                  const status = notice.sources[source]?.status;
                  const label = status === "degraded" ? "Reduced coverage"
                    : ["updated", "unchanged", "ok", "not-modified"].includes(status) ? "Verified"
                      : status === "error" ? "Check failed" : "Unknown";
                  return <li key={source}><span>{sourceNames[source]}</span>{" · "}<span>{label}</span></li>;
                })}
              </ul>
            )}
          </div>
        )}
      </div>
      {showCatalog && (
        <>
          <div className="grid gap-3 md:grid-cols-2">
            {sources.map(source => <SourceCard key={source} name={sourceNames[source]} source={catalog?.sources?.[source]} locale={locale} />)}
          </div>
          {catalog?.snapshot && !catalog.live && !catalog.litellm && (
            <p>{tf("Bundled price list from {date}.", { date: date(catalog.snapshot.syncedAt, locale) })}</p>
          )}
          <Conflicts conflicts={catalog?.conflicts} locale={locale} />
        </>
      )}
    </Card>
  );
}
