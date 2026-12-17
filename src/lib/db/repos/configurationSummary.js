import registry from "open-sse/providers/registry/index.js";
import { getAdapter } from "../driver.js";
import { SCHEMA_VERSION } from "../schema.js";

const providerIds = new Set(registry.map(entry => entry.id));
const authTypes = new Set(["oauth", "apikey", "cookie", "access_token"]);
const nodeTypes = new Set(["openai-compatible", "anthropic-compatible", "custom-embedding"]);

// Project only routing metadata. A custom ID, name, model or URL can itself
// contain credentials, so never copy free-form strings into the report.
export async function exportConfigurationSummary() {
  const db = await getAdapter();
  return db.transaction(() => {
    const nodes = new Map();
    const providerNodes = db.all("SELECT id, type FROM providerNodes ORDER BY id").map((row, i) => {
      const id = "custom-" + (i + 1);
      nodes.set(row.id, id);
      return { id, type: nodeTypes.has(row.type) ? row.type : "other" };
    });
    const connections = db.all("SELECT provider, authType, priority FROM providerConnections ORDER BY priority, id");
    const counts = db.get(`SELECT
      (SELECT count(*) FROM proxyPools) AS proxyPools,
      (SELECT count(*) FROM combos) AS combos,
      (SELECT count(*) FROM apiKeys) AS gatewayKeys,
      (SELECT count(*) FROM apiKeys WHERE budget IS NOT NULL) AS meteredKeys,
      (SELECT count(*) FROM apiKeys WHERE accessRestricted=1) AS restrictedKeys`);
    return {
      format: "proxyroute-configuration-summary-v1",
      schemaVersion: SCHEMA_VERSION,
      configurationOnly: true,
      restorable: false,
      counts,
      providerNodes,
      providerConnections: connections.map(({ provider, authType, priority }) => ({
        provider: nodes.get(provider) ?? (providerIds.has(provider) ? provider : "other"),
        authType: authTypes.has(authType) ? authType : "other",
        priority: Number.isSafeInteger(priority) ? priority : null,
        isActive: false,
        requiresCredentials: true,
      })),
    };
  });
}
