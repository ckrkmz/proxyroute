import { Fragment, useId, useState } from "react";
import Badge from "@/shared/components/Badge";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import Input from "@/shared/components/Input";
import SegmentedControl from "@/shared/components/SegmentedControl";
import { useTf } from "@/i18n/runtime";
import TariffDetails, { PriceBadges } from "./TariffDetails";
import { costMoney, modelKey, money, number, rateFields } from "./format";

const filters = [
  { value: "all", label: "All models" },
  { value: "awaiting", label: "Awaiting price" },
  { value: "custom", label: "Custom" },
];
const knownCost = "Known cost, last 30 days";
const columns = ["Model", knownCost, "Current price", "Actions"];
const catalogSources = new Set(["litellm", "models.dev", "snapshot"]);
const rateKeys = Object.keys(rateFields);

function scheduleKey(rates) {
  const values = schedule => rateKeys.map(key => schedule[key]);
  const tiers = [...(rates.tiers ?? [])].sort((a, b) => a.above - b.above);
  return JSON.stringify([values(rates), tiers.map(tier => [tier.above, values(tier)])]);
}

function currentPrice(row) {
  const tariffs = row.usageVariants?.length
    ? row.usageVariants.map(variant => variant.applied)
    : [row.currentDefault?.applied ?? row];
  const priced = tariffs.filter(tariff => tariff?.rates);
  const rates = priced[0]?.rates;
  const source = priced[0]?.pricing?.source;
  const firstSchedule = priced.length > 1 ? scheduleKey(rates) : null;
  return {
    rates,
    multiple: priced.slice(1).some(tariff => scheduleKey(tariff.rates) !== firstSchedule),
    pricing: { source, apiEquivalent: priced.every(tariff => tariff.pricing?.apiEquivalent) },
    showSource: priced.every(tariff => tariff.pricing?.source === source),
    awaiting: priced.length < tariffs.length,
    fromCatalog: priced.some(tariff => catalogSources.has(tariff.pricing?.source)),
  };
}

function CellLabel({ children }) {
  return <span aria-hidden="true" className="mb-1 block text-xs font-medium text-text-muted md:hidden">{children}</span>;
}

function ModelDetails({ row, locale }) {
  return (
    <div className="space-y-3 rounded-[8px] border border-border bg-bg-alt p-3">
      <p data-i18n-skip className="wrap-anywhere font-mono font-medium">{row.model}</p>
      <div className="grid gap-3 lg:grid-cols-2">
        <section>
          <h3 className="mb-1 font-medium">{row.usageVariants?.length ? "Current default price" : "Current price"}</h3>
          <TariffDetails tariff={row.currentDefault?.applied ?? row} locale={locale} />
        </section>
        {row.pricing?.source === "user" && (
          <section>
            <h3 className="mb-1 font-medium">Underlying source price</h3>
            <TariffDetails tariff={row.currentDefault?.underlying} locale={locale} />
          </section>
        )}
      </div>
      {!!row.usageVariants?.length && (
        <section className="space-y-2">
          <h3 className="font-medium">Usage variants</h3>
          <p className="text-text-muted">Variant prices are current. Past costs use the rates recorded at the time.</p>
          {row.usageVariants.map(variant => (
            <div key={JSON.stringify([variant.pricingModel, variant.routedModel, variant.resolvedModel, variant.serviceTier, variant.invalidServiceTier])} className="space-y-2 rounded-[8px] border border-border p-3">
              <dl className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
                <div><dt className="text-text-muted">Pricing product</dt><dd className="wrap-anywhere font-mono" data-i18n-skip={variant.pricingModel ? true : undefined}>{variant.pricingModel ?? "Unknown"}</dd></div>
                {variant.resolvedModel && variant.resolvedModel !== variant.pricingModel && (
                  <div><dt className="text-text-muted">Provider response model</dt><dd className="wrap-anywhere font-mono" data-i18n-skip>{variant.resolvedModel}</dd></div>
                )}
                <div><dt className="text-text-muted">Service tier</dt><dd className="wrap-anywhere" data-i18n-skip={variant.serviceTier ? true : undefined}>{variant.serviceTier ?? (variant.invalidServiceTier ? "Unknown" : "Default")}</dd></div>
                <div><dt className="text-text-muted">Requests</dt><dd>{number(variant.requests, locale)}</dd></div>
              </dl>
              <div className="grid gap-3 lg:grid-cols-2">
                <div><h4 className="mb-1 font-medium">Current applied price</h4><TariffDetails tariff={variant.applied} pricingModel={variant.pricingModel} locale={locale} /></div>
                <div><h4 className="mb-1 font-medium">Current underlying price</h4><TariffDetails tariff={variant.underlying} locale={locale} /></div>
              </div>
            </div>
          ))}
        </section>
      )}
      <p className="text-text-muted">USD per 1 million tokens. If no reasoning rate is listed, reasoning tokens use the output rate.</p>
    </div>
  );
}

function ModelRow({ row, price, locale, onEdit, onReset }) {
  const detailId = useId();
  const [expanded, setExpanded] = useState(false);
  const tf = useTf();
  const { model, provider, pricing } = row;
  const { rates, multiple, awaiting, pricing: displayedPricing, showSource } = price;
  return (
    <Fragment>
      <tr role="row" className="block border-t border-dashed border-border px-3 py-2 md:table-row md:[&>*]:p-3">
        <th role="rowheader" scope="row" className="block min-w-0 py-1 font-normal md:table-cell">
          <span title={model} data-i18n-skip className="block truncate font-mono">{model}</span>
          <span data-i18n-skip className="block wrap-anywhere font-mono text-xs text-text-muted">{provider}</span>
        </th>
        <td role="cell" className="block py-1 md:table-cell">
          <CellLabel>{knownCost}</CellLabel>
          <div className="metric-value wrap-anywhere">
            {row.requests === 0 ? "No usage" : costMoney(row.cost, locale)}
          </div>
          {row.requests > 0 && row.cost != null && (row.costPartial ? (
            <div>
              <Badge size="sm" variant="warning">Partial</Badge>
              <p className="text-xs text-text-muted">Cost is known for only some requests.</p>
            </div>
          ) : row.cost === 0 && <Badge size="sm">Recorded zero</Badge>)}
          {row.requests > 0 && <p className="text-xs text-text-muted">{tf("Requests: {count}", { count: number(row.requests, locale) })}</p>}
        </td>
        <td role="cell" className="block py-1 md:table-cell">
          <CellLabel>Current price</CellLabel>
          {multiple ? <Badge>Multiple prices</Badge> : rates && (
            <>
              <PriceBadges rates={rates} pricing={displayedPricing} showSource={showSource} />
              <div className="mt-1 flex flex-wrap gap-x-3 text-xs text-text-muted">
                <span>{tf("Input {price}", { price: money(rates.input, locale) })}</span>
                <span>{tf("Output {price}", { price: money(rates.output, locale) })}</span>
              </div>
            </>
          )}
          {awaiting && <PriceBadges />}
        </td>
        <td role="cell" className="block py-1 md:table-cell">
          <div className="flex flex-wrap gap-1">
            <Button size="sm" variant="outline" aria-expanded={expanded} aria-controls={detailId} onClick={() => setExpanded(!expanded)}>
              {expanded ? "Hide details" : "Show details"}
            </Button>
            <Button size="sm" variant="ghost" onClick={event => onEdit(row, event.currentTarget)}>
              {pricing?.source === "user" ? "Edit price" : "Set price"}
            </Button>
            {pricing?.source === "user" && (
              <Button size="sm" variant="ghost" onClick={event => onReset(row, event.currentTarget)}>Reset price</Button>
            )}
          </div>
        </td>
      </tr>
      <tr hidden={!expanded} id={detailId} role="row" className={expanded ? "block md:table-row" : undefined}>
        <td colSpan={4} role="cell" className="block px-3 pb-3 md:table-cell">
          {expanded && <ModelDetails row={row} locale={locale} />}
        </td>
      </tr>
    </Fragment>
  );
}

export default function ModelsTable({ models, locale, onEdit, onReset, addButton }) {
  const [filter, setFilter] = useState("all");
  const [query, setQuery] = useState("");
  const needle = query.trim().toLowerCase().replace(/ +(\([a-z\d]+\))$/, "$1");
  const summaries = models.map(row => ({ row, price: currentPrice(row) }));
  const rows = summaries.filter(({ row, price }) =>
    (filter !== "awaiting" || price.awaiting) &&
    (filter !== "custom" || row.pricing?.source === "user") &&
    [row.provider, row.model, ...(row.usageVariants ?? []).flatMap(variant => [
      variant.pricingModel, variant.routedModel, variant.resolvedModel, variant.applied?.pricing?.ref,
    ])]
      .some(id => id?.toLowerCase().includes(needle)));
  return (
    <>
      <dl className="grid grid-cols-2 gap-3 xl:grid-cols-4">
        {[
          ["Models in use", models.filter(row => row.requests > 0).length],
          ["Priced from catalog", summaries.filter(({ price }) => price.fromCatalog).length],
          ["Custom prices", models.filter(row => row.pricing?.source === "user").length],
          ["Models awaiting a price", summaries.filter(({ price }) => price.awaiting).length],
        ].map(([label, value]) => (
          <Card key={label} className="min-w-0">
            <dt className="text-[13px] text-text-muted">{label}</dt>
            <dd className="metric-value mt-2 text-[24px]">{number(value, locale)}</dd>
          </Card>
        ))}
      </dl>
      <Card padding="none" className="min-w-0 text-[13px]">
        <div className="flex flex-wrap items-center gap-3 p-3">
          <h2 className="w-full text-[15px] font-medium">Models over the last 30 days</h2>
          <SegmentedControl size="sm" options={filters} value={filter} onChange={setFilter} className="max-w-full flex-wrap overflow-visible [&>button:focus-visible]:outline-2 [&>button:focus-visible]:outline-offset-2 [&>button:focus-visible]:outline-primary" />
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Input type="search" placeholder="Filter models…" aria-label="Filter models" value={query} onChange={e => setQuery(e.target.value)} />
            {addButton}
          </div>
          <p className="w-full text-text-muted">Past costs are estimates at recorded API rates. They do not represent actual charges.</p>
          <p className="w-full text-text-muted">Current prices are in USD per 1 million tokens.</p>
        </div>
        {rows.length ? (
          <table role="table" className="block w-full table-fixed text-left md:table">
            <thead role="rowgroup" className="sr-only md:not-sr-only md:table-header-group">
              <tr role="row" className="bg-surface-2/50 [&>th]:px-3 [&>th]:py-2 [&>th]:text-xs [&>th]:font-medium">
                {columns.map((label, i) => <th role="columnheader" scope="col" key={label} className={i === 0 ? "md:w-[28%]" : undefined}>{label}</th>)}
              </tr>
            </thead>
            <tbody role="rowgroup" className="block md:table-row-group">
              {rows.map(({ row, price }) => <ModelRow key={modelKey(row)} row={row} price={price} locale={locale} onEdit={onEdit} onReset={onReset} />)}
            </tbody>
          </table>
        ) : <p className="border-t border-border p-4 text-text-muted">{models.length ? "No models match this filter." : "No models to display for the last 30 days."}</p>}
      </Card>
    </>
  );
}
