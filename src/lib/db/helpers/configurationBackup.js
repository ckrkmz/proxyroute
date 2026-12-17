import { randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";
import { seal, unseal } from "./envelope.mjs";
import { isOpenAICompatibleProvider, isAnthropicCompatibleProvider, isCustomEmbeddingProvider } from "../../../shared/constants/providers.js";

const derive = promisify(scrypt);
const FORMAT = "proxyroute-configuration-v1";
const maxBytes = 16 * 1024 * 1024;
const identity = [FORMAT, "scrypt-32768-8-3"];
let busy = false;

export function validBackupPassword(value) {
  return typeof value === "string" && value.trim().length >= 16 && Buffer.byteLength(value) <= 1024;
}

async function withKey(password, salt, fn) {
  if (!validBackupPassword(password) || busy) throw new Error("Invalid password or backup operation busy");
  busy = true;
  let key;
  try {
    key = await derive(password, salt, 32, { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 });
    return fn({ key, version: 1 });
  } finally {
    key?.fill(0);
    busy = false;
  }
}

export async function encryptConfiguration(password, payload) {
  const salt = randomBytes(16);
  const bytes = Buffer.from(JSON.stringify(payload));
  try {
    if (bytes.length > maxBytes) throw new Error("Configuration exceeds the export size limit");
    return await withKey(password, salt, key => ({
      format: FORMAT, salt: salt.toString("base64"), ciphertext: seal(key, identity, bytes),
    }));
  } finally { bytes.fill(0); }
}

const record = value => !!value && typeof value === "object" && !Array.isArray(value);
const identifier = value => typeof value === "string" && value.trim() && !value.includes("\0");

function validateConfiguration(data) {
  if (!record(data) || !record(data.settings) || !record(data.modelAliases) || !record(data.pricing) ||
      !record(data.mitmAlias) || !Array.isArray(data.customModels)) throw new Error("Invalid configuration");
  for (const name of ["apiKeys", "providerConnections", "providerNodes", "proxyPools", "combos"]) {
    if (!Array.isArray(data[name])) throw new Error("Invalid configuration");
    const ids = new Set();
    for (const row of data[name]) {
      if (!identifier(row?.id) || ids.has(row.id)) throw new Error("Invalid record identity");
      ids.add(row.id);
    }
  }
  const nodes = new Map(data.providerNodes.map(node => [node.id, node.type]));
  const pools = new Set(data.proxyPools.map(pool => pool.id));
  const providers = new Map();
  for (const { id, provider, providerSpecificData } of data.providerConnections) {
    const type = isOpenAICompatibleProvider(provider) ? "openai-compatible"
      : isAnthropicCompatibleProvider(provider) ? "anthropic-compatible"
      : isCustomEmbeddingProvider(provider) ? "custom-embedding" : null;
    if (!identifier(provider) || (type && nodes.get(provider) !== type)) throw new Error("Invalid provider reference");
    const pool = providerSpecificData?.proxyPoolId;
    if (pool != null && pool !== "" && !pools.has(pool)) throw new Error("Invalid proxy pool reference");
    providers.set(id, provider);
  }
  for (const key of data.apiKeys) {
    if (!identifier(key.key) || typeof key.isActive !== "boolean" || !record(key.access) ||
        !Array.isArray(key.allowedConnections) || !record(key.connectionProviders) ||
        !Array.isArray(key.blockedProviders)) throw new Error("Invalid gateway policy");
    const pins = key.connectionProviders;
    if (Object.keys(pins).length !== key.allowedConnections.length) throw new Error("Invalid connection mapping");
    for (const id of key.allowedConnections) {
      // A deleted pinned account still restricts the key to its original provider.
      if (!Object.hasOwn(pins, id) || !identifier(pins[id]) || (providers.has(id) && providers.get(id) !== pins[id])) {
        throw new Error("Invalid connection mapping");
      }
    }
  }
  const names = new Set();
  for (const combo of data.combos) {
    if (!identifier(combo.name) || names.has(combo.name) || !Array.isArray(combo.models)) throw new Error("Invalid combo");
    names.add(combo.name);
  }
  const models = new Set();
  for (const model of data.customModels) {
    if (!identifier(model?.providerAlias) || !identifier(model.id)) throw new Error("Invalid custom model");
    const key = [model.providerAlias, model.id, model.type || "llm"].join("|");
    if (models.has(key)) throw new Error("Duplicate custom model");
    models.add(key);
  }
}

export async function openConfiguration(password, archive) {
  if (archive?.format !== FORMAT || typeof archive.salt !== "string" || archive.salt.length !== 24 ||
      typeof archive.ciphertext !== "string" || archive.ciphertext.length > 23 * 1024 * 1024 ||
      Object.keys(archive).length !== 3) throw new Error("Invalid encrypted archive");
  const salt = Buffer.from(archive.salt, "base64");
  if (salt.length !== 16 || salt.toString("base64") !== archive.salt) throw new Error("Invalid salt");
  return withKey(password, salt, key => {
    const bytes = unseal(key, identity, archive.ciphertext);
    try {
      if (bytes.length > maxBytes) throw new Error("Configuration too large");
      const data = JSON.parse(bytes.toString("utf8"));
      validateConfiguration(data);
      return data;
    } finally { bytes.fill(0); }
  });
}
