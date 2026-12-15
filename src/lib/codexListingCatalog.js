import { getModelType, getModelUpstreamId, PROVIDER_ID_TO_ALIAS } from "open-sse/config/providerModels.js";
import { getProviderConnections } from "@/lib/localDb";
import { resolveCodexModels } from "./providerModelResolvers";

const TTL = 60 * 60_000;
const RETRY_DELAY = 60_000;
const COLD_WAIT = 2_000;
// Next can bundle the two route handlers separately within one process.
const cache = globalThis.__proxyRouteCodexListingCatalog ??= new Map();
const alias = PROVIDER_ID_TO_ALIAS.codex;

function isNonChatModel(model) {
  const kind = getModelType(alias, model);
  return !!kind && kind !== "llm";
}

function refresh(entry, connection) {
  entry.pending = resolveCodexModels(connection)
    .then(({ models, warning }) => {
      entry.ids = models && !warning ? new Set(models.map(model => model.id)) : null;
    })
    .catch(() => { entry.ids = null; })
    .finally(() => {
      entry.retryAt = Date.now() + (entry.ids ? TTL : RETRY_DELAY);
      entry.pending = null;
    });
}

// Only registry/selected rows pass through this predicate. Custom rows, aliases
// and combos are added independently by the listing routes.
export async function codexListingFilter(connections, modelAliases = {}) {
  if (!connections) {
    try {
      connections = await getProviderConnections({ provider: "codex", isActive: true });
    } catch {
      return () => true;
    }
  }
  const active = connections.filter(c => c.provider === "codex" && c.isActive !== false && c.id);
  const activeIds = new Set(active.map(c => c.id));
  for (const id of cache.keys()) {
    if (!activeIds.has(id)) cache.delete(id);
  }

  const now = Date.now();
  const entries = active.map(connection => {
    let entry = cache.get(connection.id);
    if (!entry) {
      entry = { ids: null, retryAt: 0, coldUntil: now + COLD_WAIT };
      cache.set(connection.id, entry);
    }
    if (!entry.pending && entry.retryAt <= now) refresh(entry, connection);
    return entry;
  });

  if (entries.length && !entries.some(entry => entry.ids)) {
    const remaining = Math.max(...entries.map(entry => entry.coldUntil)) - now;
    const pending = entries.flatMap(entry => entry.pending ? [entry.pending] : []);
    if (remaining > 0 && pending.length) {
      let timer;
      try {
        await Promise.race([
          Promise.all(pending),
          new Promise(resolve => { timer = setTimeout(resolve, remaining); }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (!entries.some(entry => entry.ids)) return () => true;
  const allowed = new Set(entries.flatMap(entry => entry.ids ? [...entry.ids] : []));

  // Keep configured aliases, including legacy full-model keys used by the dashboard.
  const aliases = new Set([...Object.keys(modelAliases), ...Object.values(modelAliases)]);
  // The live catalog lists chat models only; image and transcription models
  // (registry `kind`) are served by other endpoints and must stay listed.
  return model => isNonChatModel(model)
    || allowed.has(getModelUpstreamId(alias, model))
    || aliases.has(alias + "/" + model) || aliases.has("codex/" + model);
}
