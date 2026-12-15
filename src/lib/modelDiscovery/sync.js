import "server-only";

import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { AI_PROVIDERS, getProviderStorageAlias } from "@/shared/constants/providers.js";
import { addCustomModel, getCustomModels } from "@/lib/db/repos/aliasRepo.js";
import { getProviderConnections } from "@/lib/db/repos/connectionsRepo.js";
import { getDisabledByProvider } from "@/lib/db/repos/disabledModelsRepo.js";
import {
  getDiscoveryRun, getSeenModelIds, saveDiscoveryRun, recordDiscoveredModel,
  recordDiscoveryFlood, notifyDiscoveryAdditions,
} from "@/lib/db/repos/modelDiscoveryRepo.js";
import { diffDiscoveryModels } from "./diff.js";
import { listConnectionModels, supportsConnectionModels } from "./listConnectionModels.js";

const HOUR = 60 * 60_000;
const STARTUP_DELAY = 2 * 60_000;
const RETRY_DELAY = 30 * 60_000;
const PROVIDER_TIMEOUT = 20_000;
const CONCURRENCY = 4;

// Instrumentation and route handlers can be bundled separately in Next.js.
const state = globalThis[Symbol.for("proxyroute.modelDiscovery")] ??= { running: false, timer: null };

function scheduleEnabled() {
  return process.env.MODEL_DISCOVERY?.trim().toLowerCase() !== "off";
}

function intervalMs() {
  const hours = Number(process.env.MODEL_DISCOVERY_INTERVAL_HOURS || 6);
  return (Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 6) * HOUR;
}

function maxNewModels() {
  const value = Number(process.env.MODEL_DISCOVERY_MAX_NEW || 25);
  return Number.isSafeInteger(value) && value >= 0 ? value : 25;
}

export async function getModelDiscoveryState() {
  const run = await getDiscoveryRun();
  return { ...run, running: state.running, scheduled: scheduleEnabled() };
}

function selectConnections(connections) {
  const healthRank = ({ testStatus }) => testStatus === "active" ? 2
    : testStatus === "error" || testStatus === "unavailable" ? 0 : 1;
  const selected = new Map();
  for (const connection of connections) {
    if (connection.isActive === false) continue;
    const current = selected.get(connection.provider);
    // The DB returns connections in priority order. Prefer a connection
    // that has passed its health check over one whose status is unknown.
    if (!current || healthRank(connection) > healthRank(current)) {
      selected.set(connection.provider, connection);
    }
  }
  return [...selected.values()];
}

async function listWithTimeout(connection) {
  const controller = new AbortController();
  let timer;
  try {
    return await Promise.race([
      new Promise((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve({ timedOut: true });
        }, PROVIDER_TIMEOUT);
      }),
      listConnectionModels(connection, { discovery: true, signal: controller.signal }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function discoverProvider(connection, limit, additions) {
  const { provider } = connection;
  let added = 0;
  try {
    if (!supportsConnectionModels(provider)) return { status: "skip", reason: "unsupported" };
    const kinds = AI_PROVIDERS[provider]?.serviceKinds;
    if (Array.isArray(kinds) && !kinds.includes("llm")) return { status: "skip", reason: "non-chat" };

    const result = await listWithTimeout(connection);
    // A resolver warning can accompany a static fallback. Never discover from it.
    if (result.timedOut) return { status: "error", reason: "timeout" };
    if (result.error || result.warning || !Array.isArray(result.models)) {
      return {
        status: "error", reason: "catalog unavailable",
        ...(Number.isInteger(result.status) ? { upstreamStatus: result.status } : {}),
      };
    }

    const providerAlias = getProviderStorageAlias(provider);
    const [customModels, disabledIds, seenIds] = await Promise.all([
      getCustomModels(), getDisabledByProvider(providerAlias), getSeenModelIds(provider),
    ]);
    const fresh = diffDiscoveryModels({
      provider,
      liveModels: result.models,
      registryModels: getModelsByProviderId(provider),
      customModels: customModels.filter((model) => model?.providerAlias === providerAlias),
      disabledIds,
      seenIds,
    });
    if (fresh.length > limit) {
      const available = await recordDiscoveryFlood(provider, fresh.map(({ id }) => id), Date.now());
      return { status: "skip", reason: "flood guard", available };
    }

    for (const { id, name } of fresh) {
      const at = Date.now();
      const inserted = await addCustomModel({ providerAlias, id, type: "llm", name }, {
        beforeInsert: (db) => recordDiscoveredModel(db, { provider, providerAlias, id, at }),
      });
      if (inserted) {
        additions.push({ providerAlias, id });
        added++;
      }
    }
    return { status: "ok", added };
  } catch {
    // Exceptions from upstreams may contain credentials, URLs or bodies.
    return { status: "error", reason: "discovery failed", added };
  }
}

export async function runModelDiscovery() {
  if (state.running) return null;
  state.running = true;
  const statuses = new Map();
  const additions = [];
  let lastError = null;
  try {
    const work = selectConnections(await getProviderConnections()).values();
    const limit = maxNewModels();
    await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
      for (const connection of work) {
        statuses.set(connection.provider, await discoverProvider(connection, limit, additions));
      }
    }));
    await notifyDiscoveryAdditions(additions, Date.now());
  } catch {
    lastError = "Model discovery could not finish";
  }

  const run = {
    lastRun: new Date().toISOString(),
    lastError,
    providers: Object.fromEntries(statuses),
    added: additions.length,
  };
  try {
    await saveDiscoveryRun(run);
  } catch {
    run.lastError = "Model discovery status could not be saved";
  } finally {
    state.running = false;
  }
  return run;
}

export function startModelDiscovery() {
  if (state.timer || !scheduleEnabled()) return;
  const schedule = (delay) => {
    state.timer = setTimeout(async () => {
      const result = await runModelDiscovery();
      // Retry early only when the run itself failed. One provider with an expired
      // token must not make every other upstream get polled every 30 minutes.
      const failed = !result || result.lastError;
      schedule(failed ? RETRY_DELAY : intervalMs());
    }, delay);
    state.timer.unref();
  };
  schedule(STARTUP_DELAY);
}
