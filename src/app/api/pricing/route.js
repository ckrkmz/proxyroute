import { describeAudit } from "@/lib/observability/audit.js";
import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { getPricing, updatePricing, resetPricing, resetAllPricing } from "@/lib/localDb.js";
import { getDefaultPricing } from "open-sse/providers/pricing.js";
import { requireDashboardAdmin } from "@/dashboardGuard";

// Names become object keys in the stored table: refuse prototype keys and junk.
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const validName = (name) => typeof name === "string" && name.length > 0 && name.length <= 200 && !UNSAFE_KEYS.has(name);

/**
 * GET /api/pricing
 * Get current pricing configuration (merged user + defaults)
 */
export async function GET() {
  try {
    const pricing = await getPricing();
    return NextResponse.json(pricing);
  } catch (error) {
    console.error("Error fetching pricing:", error);
    return NextResponse.json(
      { error: "Failed to fetch pricing" },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/pricing
 * Update pricing configuration
 * Body: { provider: { model: { input: number, output: number, cached: number, ... } } }
 */
async function patchHandler(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  try {
    const body = await request.json();

    // Validate body structure
    if (typeof body !== "object" || body === null) {
      return NextResponse.json(
        { error: "Invalid pricing data format" },
        { status: 400 }
      );
    }

    // Validate pricing structure
    for (const [provider, models] of Object.entries(body)) {
      if (!validName(provider)) {
        return NextResponse.json({ error: "Invalid provider name" }, { status: 400 });
      }
      if (typeof models !== "object" || models === null) {
        return NextResponse.json(
          { error: `Invalid pricing for provider: ${provider}` },
          { status: 400 }
        );
      }

      for (const [model, pricing] of Object.entries(models)) {
        if (!validName(model)) {
          return NextResponse.json({ error: `Invalid model name for provider: ${provider}` }, { status: 400 });
        }
        if (typeof pricing !== "object" || pricing === null) {
          return NextResponse.json(
            { error: `Invalid pricing for model: ${provider}/${model}` },
            { status: 400 }
          );
        }

        // Validate pricing fields
        const validFields = ["input", "output", "cached", "reasoning", "cache_creation"];
        for (const [key, value] of Object.entries(pricing)) {
          if (!validFields.includes(key)) {
            return NextResponse.json(
              { error: `Invalid pricing field: ${key} for ${provider}/${model}` },
              { status: 400 }
            );
          }
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1_000_000) {
            return NextResponse.json(
              { error: `Invalid pricing value for ${key} in ${provider}/${model}: must be a finite non-negative number` },
              { status: 400 }
            );
          }
        }
        if (!Number.isFinite(pricing.input) || !Number.isFinite(pricing.output)) {
          return NextResponse.json(
            { error: `Pricing for ${provider}/${model} needs both input and output rates` },
            { status: 400 }
          );
        }
      }
    }

    describeAudit(request, { target: Object.keys(body).join(", ") });
    const updatedPricing = await updatePricing(body);
    return NextResponse.json(updatedPricing);
  } catch (error) {
    console.error("Error updating pricing:", error);
    return NextResponse.json(
      { error: "Failed to update pricing" },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/pricing
 * Reset pricing to defaults
 * Query params: ?provider=xxx&model=yyy (optional)
 */
async function deleteHandler(request) {
  const denied = await requireDashboardAdmin(request);
  if (denied) return denied;
  try {
    const { searchParams } = new URL(request.url);
    const provider = searchParams.get("provider");
    const model = searchParams.get("model");

    describeAudit(request, { target: [provider, model].filter(Boolean).join("/") || "all" });
    if (provider && model) {
      // Reset specific model
      await resetPricing(provider, model);
    } else if (provider) {
      // Reset entire provider
      await resetPricing(provider);
    } else {
      // Reset all pricing
      await resetAllPricing();
    }

    const pricing = await getPricing();
    return NextResponse.json(pricing);
  } catch (error) {
    console.error("Error resetting pricing:", error);
    return NextResponse.json(
      { error: "Failed to reset pricing" },
      { status: 500 }
    );
  }
}

/**
 * GET /api/pricing/defaults
 * Get default pricing configuration
 */
export async function GET_DEFAULTS() {
  try {
    const defaultPricing = getDefaultPricing();
    return NextResponse.json(defaultPricing);
  } catch (error) {
    console.error("Error fetching default pricing:", error);
    return NextResponse.json(
      { error: "Failed to fetch default pricing" },
      { status: 500 }
    );
  }
}

export const PATCH = withAudit("pricing.update", patchHandler);
export const DELETE = withAudit("pricing.reset", deleteHandler);
