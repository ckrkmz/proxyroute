import { requireDashboardAdmin } from "@/dashboardGuard";
import { withAudit as recordAudit } from "@/lib/observability/auditRoute.js";
import { SUBSCRIPTION_PROVIDERS } from "open-sse/providers/catalogPricing.js";
import { RATE_NAMES, isRate, isRecord, own } from "open-sse/providers/pricingRates.js";
import { modelId } from "@/lib/usage/modelDisplay.js";

export { modelId };

export const providerId = (value) => typeof value === "string" && /^[a-z\d][a-z\d_-]{0,199}$/i.test(value)
  ? modelId(value) : null;
export const serviceTierId = (value) => typeof value === "string" && /^[a-z\d][a-z\d_-]{0,63}$/i.test(value)
  ? modelId(value) : null;

export function usageVariantIdentity(row) {
  const resolvedModel = modelId(row.resolvedModel);
  const serviceTier = serviceTierId(row.serviceTier);
  return {
    // Only legacy rows can use the response identity for tariff selection.
    pricingModel: row.hasPricingModel ? modelId(row.pricingModel) : resolvedModel,
    routedModel: row.hasPricingModel ? modelId(row.routedModel) : null,
    resolvedModel,
    serviceTier,
    invalidServiceTier: row.serviceTier !== null && serviceTier === null,
  };
}

export const rateNames = Object.keys(RATE_NAMES);
export const count = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
export const amount = (value) => isRate(value) ? value : null;

function calendarDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}

export const timestamp = (value) => typeof value === "string" &&
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(value) &&
  calendarDate(value.slice(0, 10)) !== null && Number.isFinite(Date.parse(value)) ? value : null;

export const snapshotTimestamp = (value) => calendarDate(value) ?? timestamp(value);

export function json(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export function adminOnly(handler, failure) {
  return async (request, ...args) => {
    try {
      const denied = await requireDashboardAdmin(request);
      if (denied) {
        denied.headers.set("Cache-Control", "no-store");
        return denied;
      }
      return await handler(request, ...args);
    } catch {
      return json({ error: failure }, 500);
    }
  };
}

// Authorize before withAudit resolves actor information or writes an audit entry.
export function withAudit(action, handler, failure) {
  return adminOnly(recordAudit(action, handler), failure);
}

export function validQuery(params, names) {
  return [...params.keys()].every(key => names.includes(key) && params.getAll(key).length === 1);
}

export function pageParam(params, name, fallback, min, max) {
  const value = params.get(name);
  if (value === null) return fallback;
  const number = /^\d{1,16}$/.test(value) ? Number(value) : NaN;
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : null;
}

export function numericRates(rates) {
  return Object.fromEntries(rateNames.flatMap(field => {
    const value = own(rates, field);
    return isRate(value) ? [[field, value]] : [];
  }));
}

export function pricingTable(table) {
  return Object.fromEntries(Object.entries(table ?? {}).flatMap(([provider, models]) => {
    if (!providerId(provider) || !isRecord(models)) return [];
    return [[provider, Object.fromEntries(Object.entries(models).flatMap(([model, schedule]) => {
      if (!modelId(model)) return [];
      const rates = numericRates(schedule);
      return Object.keys(rates).length ? [[model, rates]] : [];
    }))]];
  }));
}

function ratesWithTiers(schedule) {
  const rates = numericRates(schedule);
  if (rates.input === undefined || rates.output === undefined) return null;
  const tiers = Array.isArray(schedule.tiers) ? schedule.tiers.flatMap(tier => {
    const above = count(tier?.above);
    const fields = numericRates(tier);
    return above > 0 && Object.keys(fields).length ? [{ above, ...fields }] : [];
  }) : [];
  return tiers.length ? { ...rates, tiers } : rates;
}

const pricingSources = ["user", "litellm", "models.dev", "snapshot", "default"];
const pricingKinds = ["custom", "gateway", "vendor"];

function version(value, sourceTimestamp) {
  if (typeof value === "string" && /^(?:legacy|\d{1,16})$/.test(value)) return value;
  return sourceTimestamp(value) ?? count(value);
}

export function publicTariff(tariff, provider) {
  const pricing = tariff?.pricing;
  const rates = ratesWithTiers(tariff?.rates);
  const sourceTimestamp = pricing?.source === "snapshot" ? snapshotTimestamp : timestamp;
  return {
    rates,
    pricing: {
      source: pricingSources.includes(pricing?.source) ? pricing.source : null,
      kind: pricingKinds.includes(pricing?.kind) ? pricing.kind : null,
      matched: typeof pricing?.matched === "boolean" ? pricing.matched : null,
      ref: modelId(pricing?.ref),
      version: version(pricing?.version, sourceTimestamp),
      tariffVersion: count(pricing?.tariffVersion),
      syncedAt: sourceTimestamp(pricing?.syncedAt),
      updatedAt: timestamp(pricing?.updatedAt),
      validFrom: timestamp(pricing?.validFrom),
      validTo: timestamp(pricing?.validTo),
      serviceTier: serviceTierId(pricing?.serviceTier),
      apiEquivalent: rates ? pricing?.apiEquivalent === true || SUBSCRIPTION_PROVIDERS.has(provider) : null,
    },
  };
}
