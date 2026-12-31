import { describeAudit } from "@/lib/observability/audit.js";
import { getPricing, updatePricing, resetPricing } from "@/lib/db/repos/pricingRepo.js";
import { isRecord } from "open-sse/providers/pricingRates.js";
import {
  adminOnly, json, modelId, numericRates, pricingTable, providerId, validQuery, withAudit,
} from "./management.js";

export const dynamic = "force-dynamic";

export const GET = adminOnly(async () => json(pricingTable(await getPricing())), "Failed to fetch pricing");

function validUpdate(body) {
  if (!isRecord(body)) return false;
  const providers = Object.entries(body);
  return providers.length > 0 && providers.every(([provider, models]) => {
    if (!providerId(provider) || !isRecord(models)) return false;
    const entries = Object.entries(models);
    return entries.length > 0 && entries.every(([model, rates]) => {
      if (!modelId(model) || !isRecord(rates)) return false;
      const fields = numericRates(rates);
      return fields.input !== undefined && fields.output !== undefined &&
        Object.keys(fields).length === Object.keys(rates).length &&
        Object.values(fields).every(value => value <= 1_000_000);
    });
  });
}

async function patchHandler(request) {
  const body = await request.json().catch(() => null);
  if (!validUpdate(body)) return json({ error: "Invalid pricing data" }, 400);

  describeAudit(request, { target: Object.keys(body).join(", ") });
  return json(pricingTable(await updatePricing(body)));
}

async function deleteHandler(request) {
  const params = new URL(request.url).searchParams;
  const provider = providerId(params.get("provider"));
  const model = modelId(params.get("model"));
  if (!provider || !model || !validQuery(params, ["provider", "model"])) {
    return json({ error: "A valid provider and model are required" }, 400);
  }

  describeAudit(request, { target: `${provider}/${model}` });
  await resetPricing(provider, model);
  return json(pricingTable(await getPricing()));
}

export const PATCH = withAudit("pricing.update", patchHandler, "Failed to update pricing");
export const DELETE = withAudit("pricing.reset", deleteHandler, "Failed to reset pricing");
