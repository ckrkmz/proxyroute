// Settings contract for auto-using reset credits before they expire. Client-safe: no server imports.
export const RESET_CREDIT_AUTO_USE_KEY = "resetCreditAutoUse";
export const DEFAULT_LEAD_MINUTES = 5;
// The scheduler ticks every minute, so a shorter lead could miss the expiry.
export const MIN_LEAD_MINUTES = 2;
export const MAX_LEAD_MINUTES = 60;

export function isValidLeadMinutes(value) {
  return Number.isInteger(value) && value >= MIN_LEAD_MINUTES && value <= MAX_LEAD_MINUTES;
}

export function normalizeAutoUseConfig(raw) {
  const connections = {};
  if (raw?.connections && typeof raw.connections === "object" && !Array.isArray(raw.connections)) {
    for (const [id, value] of Object.entries(raw.connections)) {
      if (typeof value === "boolean") connections[id] = value;
    }
  }
  return {
    enabled: raw?.enabled === true,
    leadMinutes: isValidLeadMinutes(raw?.leadMinutes) ? raw.leadMinutes : DEFAULT_LEAD_MINUTES,
    connections,
  };
}

// A per-account choice wins over the all-accounts default.
export function isAutoUseEnabled(config, connectionId) {
  return Object.hasOwn(config.connections, connectionId) ? config.connections[connectionId] : config.enabled;
}

export function hasAnyAutoUseEnabled(settings) {
  const config = normalizeAutoUseConfig(settings?.[RESET_CREDIT_AUTO_USE_KEY]);
  return config.enabled || Object.values(config.connections).some(Boolean);
}

export function supportsResetCredits(connection) {
  if (connection?.provider === "codex") return connection.authType === "oauth" || connection.authType === "access_token";
  return connection?.provider === "claude" && connection.authType === "oauth";
}
