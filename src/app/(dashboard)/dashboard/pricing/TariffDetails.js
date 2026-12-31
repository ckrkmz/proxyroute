import Badge from "@/shared/components/Badge";
import { useTf } from "@/i18n/runtime";
import { date, money, number, rateFields, sourceNames, versionLabel } from "./format";

export function PriceBadges({ rates, pricing, showSource = true }) {
  if (!rates) return <Badge variant="warning">Awaiting price</Badge>;
  const free = [rates, ...(rates.tiers ?? [])].every(schedule =>
    Object.keys(rateFields).every(field => schedule[field] == null || schedule[field] === 0));
  return (
    <div className="flex flex-wrap gap-1">
      {free && <Badge variant="success">Free</Badge>}
      {pricing?.apiEquivalent && <Badge variant="info">API equivalent</Badge>}
      {showSource && <Badge variant={pricing?.source === "user" ? "primary" : "default"}>
        {pricing?.source === "user" ? "Custom price" : sourceNames[pricing?.source] ?? "Unknown source"}
      </Badge>}
    </div>
  );
}

function Rates({ rates, inherited, locale }) {
  return (
    <dl className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-3">
      {Object.entries(rateFields).map(([field, label]) => {
        const inheritedRate = rates[field] == null ? inherited?.[field] : undefined;
        const value = inheritedRate ?? rates[field];
        return (
          <div key={field}>
            <dt className="text-text-muted">{label}</dt>
            <dd className="metric-value wrap-anywhere">
              {value === undefined ? "—" : money(value, locale)}
              {inheritedRate != null && <small className="ml-1 text-text-muted">Inherited</small>}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

export default function TariffDetails({ tariff, pricingModel, locale }) {
  const tf = useTf();
  const rates = tariff?.rates;
  const pricing = tariff?.pricing;
  if (!rates) return <PriceBadges />;
  const ref = pricing?.ref;
  const separator = ref?.indexOf("/") ?? -1;
  const differentProduct = pricingModel && separator > 0 && ref.slice(separator + 1) !== pricingModel;
  const sorted = [...(rates.tiers ?? [])].sort((a, b) => a.above - b.above);
  const tiers = sorted.map((tier, index) => ({
    tier,
    inherited: Object.assign({}, rates, ...sorted.slice(0, index)),
  }));
  return (
    <div className="min-w-0 space-y-2">
      <PriceBadges rates={rates} pricing={pricing} />
      <dl className="grid grid-cols-2 gap-2 text-[12px] sm:grid-cols-3">
        {[
          [differentProduct ? "Tariff product" : "Matched reference", ref, true],
          ["Tariff version", versionLabel(pricing?.tariffVersion, locale)],
          ["Version", versionLabel(pricing?.version, locale)],
          ["Last synced", pricing?.syncedAt && date(pricing.syncedAt, locale)],
          ["Valid from", pricing?.validFrom && date(pricing.validFrom, locale)],
          ["Valid to", pricing?.validTo && date(pricing.validTo, locale)],
        ].filter(([, value]) => value != null).map(([label, value, id]) => (
          <div key={label}>
            <dt className="text-text-muted">{label}</dt>
            <dd className="wrap-anywhere" data-i18n-skip={id ? true : undefined}>{value}</dd>
          </div>
        ))}
      </dl>
      <Rates rates={rates} locale={locale} />
      {tiers.map(({ tier, inherited }) => (
        <div key={tier.above} className="space-y-1 border-t border-dashed border-border pt-2">
          <p className="font-medium">{tf("Above {count} prompt tokens", { count: number(tier.above, locale) })}</p>
          <Rates rates={tier} inherited={inherited} locale={locale} />
        </div>
      ))}
    </div>
  );
}
