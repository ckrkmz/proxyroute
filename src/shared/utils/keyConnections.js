import { MAX_KEY_CONNECTIONS, MAX_KEY_BLOCKED_PROVIDERS } from "../constants/keyConnections.js";
import { resolveProviderId } from "../constants/providers.js";

export function validateKeyConnections(value) {
  if (value === null) return { value: [] };
  if (!Array.isArray(value) || value.length > MAX_KEY_CONNECTIONS) {
    return { error: `allowedConnections must be an array of at most ${MAX_KEY_CONNECTIONS} IDs` };
  }
  if (value.some(id => typeof id !== "string" || !id.trim()) || new Set(value).size !== value.length) {
    return { error: "allowedConnections must contain unique, nonempty string IDs" };
  }
  return { value };
}

export function validateBlockedProviders(value) {
  if (value === null) return { value: [] };
  if (!Array.isArray(value) || value.length > MAX_KEY_BLOCKED_PROVIDERS) {
    return { error: `blockedProviders must be an array of at most ${MAX_KEY_BLOCKED_PROVIDERS} provider IDs` };
  }
  if (value.some(provider => typeof provider !== "string" || !provider.trim())) {
    return { error: "blockedProviders must contain nonempty string provider IDs" };
  }
  const canonical = value.map(provider => resolveProviderId(provider.trim()));
  if (new Set(canonical).size !== canonical.length) {
    return { error: "blockedProviders must contain unique provider IDs" };
  }
  return { value: canonical };
}

export function groupKeyConnections(ids, providers, resolveProviderId) {
  const groups = new Map();
  for (const id of ids) {
    const provider = Object.hasOwn(providers, id) && providers[id];
    if (typeof provider !== "string" || !provider) throw new Error("Missing pinned provider");
    const providerId = resolveProviderId(provider);
    if (!groups.has(providerId)) groups.set(providerId, new Set());
    groups.get(providerId).add(id);
  }
  return groups;
}

// Accounts that a Daybreak Blue key may use. OpenAI grants the program per account,
// so administrators mark the enrolled ones. Until one is marked, every Codex account
// stays a candidate. Pass inactive accounts too: pausing the only enrolled account
// must not open the others.
export function daybreakBlueAccounts(connections) {
  const codex = connections.filter(account => account.provider === "codex");
  const enrolled = codex.filter(account => account.daybreakBlue === true);
  return enrolled.length ? enrolled : codex;
}

export function accountLabel(account) {
  const name = account.name || account.displayName;
  if (name && account.email && name !== account.email) return name + " · " + account.email;
  return name || account.email || account.id;
}

// No IDs for a provider means every account (including future accounts) is allowed.
export function toggleAccount(selection, connections, id, on) {
  const account = connections.find(item => item.id === id);
  if (!account) return selection;
  const ids = connections.filter(item => item.provider === account.provider).map(item => item.id);
  const group = new Set(ids);
  const pinned = selection.filter(value => group.has(value));
  const enabled = new Set(pinned.length ? pinned : ids);
  if (on) enabled.add(id);
  else enabled.delete(id);
  if (!enabled.size) return selection;

  const next = selection.filter(value => !group.has(value));
  if (enabled.size !== ids.length) next.push(...enabled);
  return next.length <= MAX_KEY_CONNECTIONS ? next : selection;
}
