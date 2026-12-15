import { publicText } from "../../../shared/utils/keyOwnership.js";
import { getAdapter } from "../driver.js";
import { validateKeyConnections, validateBlockedProviders } from "../../../shared/utils/keyConnections.js";
import { resolveProviderId } from "../../../shared/constants/providers.js";

export class KeyConnectionError extends Error {}

export function migrateKeyConnections(db) {
  const columns = new Set(db.all("PRAGMA table_info(apiKeys)").map(column => column.name));
  for (const field of ["allowedConnections", "connectionProviders"]) {
    if (!columns.has(field)) db.exec(`ALTER TABLE apiKeys ADD COLUMN ${field} TEXT`);
  }
}

// Resolve and store both columns in the key write transaction. Only trusted
// backups may supply ownership for IDs which have since been deleted.
export function writeKeyConnections(db, keyId, input, backupProviders = null, blockedInput = []) {
  const checked = validateKeyConnections(input);
  if (checked.error) throw new KeyConnectionError(checked.error);
  const blocked = validateBlockedProviders(blockedInput);
  if (blocked.error) throw new KeyConnectionError(blocked.error);
  const blockedSet = new Set(blocked.value);
  const ids = checked.value;
  const providers = Object.create(null);
  if (ids.length) {
    const placeholders = ids.map(() => "?").join(", ");
    const rows = db.all(`SELECT id, provider FROM providerConnections WHERE id IN (${placeholders})`, ids);
    for (const row of rows) providers[row.id] = row.provider;
    for (const id of ids) {
      const saved = backupProviders && Object.hasOwn(backupProviders, id) ? backupProviders[id] : null;
      if (saved && providers[id] && saved !== providers[id]) {
        throw new KeyConnectionError("Connection provider differs from backup");
      }
      providers[id] ??= saved;
      if (typeof providers[id] !== "string" || !providers[id].trim()) {
        throw new KeyConnectionError("Unknown connection in allowedConnections");
      }
      if (blockedSet.has(resolveProviderId(providers[id]))) {
        delete providers[id];
        continue;
      }
    }
  }
  const keptIds = ids.filter(id => Object.hasOwn(providers, id));
  db.run("UPDATE apiKeys SET allowedConnections = ?, connectionProviders = ?, blockedProviders = ? WHERE id = ?", [
    keptIds.length ? JSON.stringify(keptIds) : null,
    keptIds.length ? JSON.stringify(Object.fromEntries(keptIds.map(id => [id, providers[id]]))) : null,
    blocked.value.length ? JSON.stringify(blocked.value) : null,
    keyId,
  ]);
  return { allowedConnections: keptIds, blockedProviders: blocked.value };
}

// Project metadata only; credentials never enter the result or need decryption.
export async function getPinnedKeysByConnection() {
  const db = await getAdapter();
  const byConnection = new Map();
  const rows = db.all(`
    SELECT id, name, allowedConnections
    FROM apiKeys
    WHERE allowedConnections IS NOT NULL
    ORDER BY name, id
  `);
  for (const row of rows) {
    const key = { id: row.id, name: publicText(row.name) ?? row.id };
    for (const connectionId of JSON.parse(row.allowedConnections)) {
      if (!byConnection.has(connectionId)) byConnection.set(connectionId, []);
      byConnection.get(connectionId).push(key);
    }
  }
  return byConnection;
}
