import { CATALOG_VERSION } from "open-sse/providers/catalogOverride.js";
import { buildPricing, isModelId } from "open-sse/providers/catalogPricing.js";
import { isRecord, own } from "open-sse/providers/pricingRates.js";
import { isBulkLoss, SourceError } from "./sources.js";

const positiveLimit = value => Number.isSafeInteger(value) && value > 0;
const MODALITY_BY_INPUT = { image: "vision", pdf: "pdf", audio: "audioInput", video: "videoInput" };
// Ignore limit differences below this: gateways round 200000 vs 202752.
const LIMIT_TOLERANCE = 0.1;

// proxyroute provider id -> models.dev provider id: the same gateway under another
// name. Both halves of the catalog are stored against the local id, so this runs
// while building rather than on every lookup. Providers absent here keep whatever
// the local pattern table resolves; names that already match need no entry.
export const PROVIDER_ALIASES = {
  "github": "github-copilot",
  "glm": "zai",
  "glm-cn": "zhipuai",
  "claude": "anthropic",
  "gemini": "google",
  "kimi": "moonshotai",
  "kimi-cn": "moonshotai-cn",
  "qwen": "alibaba",
  "qwen-cn": "alibaba-cn",
  "zhipu": "zhipuai",
  "hunyuan": "tencent",
  "doubao": "volcengine",
  "cloudflare-ai": "cloudflare-workers-ai",
};

// "zai-org/GLM-4.6V:free" -> "glm-4.6v"
function baseId(modelId) {
  const withoutVendor = modelId.includes("/") ? modelId.split("/").pop() : modelId;
  return withoutVendor.toLowerCase().split(":")[0];
}

// Trimmed copy of the upstream catalog, kept for the add-models skill: same
// models, ~470KB instead of 4.3MB.
function slim(catalog) {
  const out = Object.create(null);
  for (const [providerId, provider] of Object.entries(catalog)) {
    const models = Object.create(null);
    for (const [modelId, model] of Object.entries(provider?.models || {})) {
      models[modelId] = {
        i: (model?.modalities?.input || []).filter(value => typeof value === "string" && value !== "text"),
        c: positiveLimit(model?.limit?.context) ? model.limit.context : undefined,
        o: positiveLimit(model?.limit?.output) ? model.limit.output : undefined,
        r: model?.reasoning === true || undefined,
      };
    }
    out[providerId] = models;
  }
  return out;
}

export function build(catalog, entries) {
  // Upstream provider id -> the local ids it belongs to, taken from the registry
  // snapshot so a gateway listed upstream under another name is still filed
  // under the name requests arrive with. One upstream name can back more than one
  // local id (glm-cn and zhipu are both zhipuai) and each has to resolve; the
  // snapshot only covers the built-in registry, so an upstream provider it does
  // not mention keeps its own name.
  const localIds = new Map();
  for (const { provider } of entries) {
    const upstreamId = own(PROVIDER_ALIASES, provider) || provider;
    let locals = localIds.get(upstreamId);
    if (!locals) localIds.set(upstreamId, (locals = []));
    if (!locals.includes(provider)) locals.push(provider);
  }

  // Index once: the raw upstream record per provider+model for limits, and the
  // modalities each gateway declares for it.
  const byProvider = Object.create(null);
  // Modalities are recorded per gateway upstream and gateways disagree about the
  // same weights — some do not proxy images at all — so the key is provider +
  // model. Keying by model id alone let short ids collide across vendors: "auto",
  // "free" and "efficient" are router modes in one catalog and model names in
  // another, so a router mode inherited a stranger's vision.
  const models = Object.create(null);
  for (const [providerId, provider] of Object.entries(catalog)) {
    const locals = localIds.get(providerId) || [providerId];
    const modelsById = Object.create(null);
    const seen = new Set();
    for (const [modelId, model] of Object.entries(provider?.models || {})) {
      const id = baseId(modelId);
      modelsById[id] = model;
      // One entry per provider+model: several upstream ids can normalize to the
      // same model (claude-opus-4-thinking:1024, :8192, :32768 …) and must not
      // stack their modalities.
      if (seen.has(id)) continue;
      seen.add(id);
      const declared = {};
      for (const input of model?.modalities?.input || []) {
        const key = typeof input === "string" && own(MODALITY_BY_INPUT, input);
        if (key) declared[key] = true;
      }
      if (Object.keys(declared).length) {
        // Filed under every local id requests arrive with, and under the upstream
        // id too: a custom provider node can carry the upstream name without
        // appearing in the registry snapshot, and nothing else would resolve for
        // it. The reader takes whichever key it is handed.
        for (const local of locals) models[`${local}:${id}`] = declared;
        if (!locals.includes(providerId)) models[`${providerId}:${id}`] = declared;
      }
    }
    byProvider[providerId] = modelsById;
  }

  // Limits belong to the gateway — each truncates differently — so only the
  // matching provider's own numbers are used, keyed by provider + model.
  const providers = {};
  for (const { provider, model, contextLength, current } of entries) {
    const alias = own(PROVIDER_ALIASES, provider);
    const upstream = own(catalog, provider) ? provider : (own(catalog, alias) ? alias : null);
    const entry = upstream && byProvider[upstream]?.[baseId(model)];
    if (!entry) continue;

    const delta = {};
    const { context, output } = entry.limit || {};
    if (positiveLimit(context) && !contextLength
      && Math.abs(context - current.contextWindow) / current.contextWindow > LIMIT_TOLERANCE) {
      delta.contextWindow = context;
    }
    if (positiveLimit(output)
      && Math.abs(output - current.maxOutput) / current.maxOutput > LIMIT_TOLERANCE) {
      delta.maxOutput = output;
    }
    if (Object.keys(delta).length) (providers[provider] || (providers[provider] = {}))[model] = delta;
  }

  return { models, providers };
}

function usableModelsCatalog(raw) {
  return Object.keys(raw).length > 0 && Object.entries(raw).every(([provider, entry]) =>
    isModelId(provider) && !provider.includes("/") && isRecord(entry?.models) &&
    Object.entries(entry.models).every(([id, model]) => isModelId(id) && isRecord(model) &&
      (model.modalities?.input === undefined || Array.isArray(model.modalities.input))));
}

export function bulkCapabilityLoss(previous, current) {
  let total = 0;
  let missing = 0;
  for (const [provider, rows] of Object.entries(previous ?? {})) {
    if (!isRecord(rows)) continue;
    const next = own(current, provider);
    for (const id of Object.keys(rows)) {
      total++;
      if (!own(next, id)) missing++;
    }
  }
  return isBulkLoss(total, missing) ? missing : 0;
}

export async function buildModelsDev(raw, etag) {
  if (!usableModelsCatalog(raw)) throw new SourceError("validation");
  const [{ default: registry }, { getCapabilitiesForModel, setCatalogSource }] = await Promise.all([
    import("open-sse/providers/registry/index.js"),
    import("open-sse/providers/capabilities.js"),
  ]);
  const previous = globalThis.__prCatalogSource ?? null;
  let entries;
  try {
    // Compare against static limits so the capability overlay does not erase itself.
    setCatalogSource(null);
    entries = registry.flatMap(provider => (provider.models || []).map(model => ({
      provider: provider.id, model: model.id, contextLength: model.contextLength,
      current: getCapabilitiesForModel(provider.id, model.id),
    })));
  } finally {
    setCatalogSource(previous);
  }
  const { providers } = buildPricing(raw, registry.map(provider => provider.id));
  const trimmed = slim(raw);
  return {
    providers,
    slim: trimmed,
    capabilities(previous, retained, current) {
      if (current && retained.length && Object.entries(trimmed).every(([provider, rows]) =>
        Object.entries(rows).every(([id, row]) =>
          JSON.stringify(row) === JSON.stringify(own(own(previous, provider), id))))) return null;
      // Project capabilities only after checking the original download for
      // bulk loss. Restore only the exact scoped IDs absent from this response.
      const catalog = Object.assign(Object.create(null), raw);
      for (const [provider, model] of retained) {
        const saved = own(own(previous, provider), model);
        const upstream = own(raw, provider);
        if (!Array.isArray(saved?.i) || own(upstream?.models, model)) continue;
        if (catalog[provider] === upstream) {
          catalog[provider] = { models: Object.assign(Object.create(null), upstream?.models) };
        }
        catalog[provider].models[model] = {
          modalities: { input: saved.i }, limit: { context: saved.c, output: saved.o }, reasoning: saved.r,
        };
      }
      return {
        slim: retained.length ? slim(catalog) : trimmed,
        table: { v: CATALOG_VERSION, etag: retained.length ? null : etag, syncedAt: Date.now(), ...build(catalog, entries) },
      };
    },
  };
}
