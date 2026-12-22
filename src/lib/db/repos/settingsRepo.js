import { endCaptureWindow, logRetentionDays } from "../logRetention.js";
import { COMPRESSION_PROFILES, isCompressionProfile } from "../../../../open-sse/config/compressionProfiles.js";
import { getAdapter } from "../driver.js";
import ingress from "../../../../public-ingress.cjs";
import { decodeConfig, encodeConfig } from "../helpers/providerEncryption.js";

import { nextSessionEpoch, normalizeRoleList, sessionEpoch } from "../../auth/dashboardRoles.js";

const DEFAULT_MITM_ROUTER_BASE = "http://localhost:20128";
const DEFAULT_HEADROOM_URL = process.env.HEADROOM_URL || "http://localhost:8787";

const DEFAULT_SETTINGS = {
  cloudEnabled: false,
  tunnelEnabled: false,
  tunnelUrl: "",
  tunnelProvider: "cloudflare",
  tailscaleEnabled: false,
  tailscaleUrl: "",
  stickyRoundRobinLimit: 3,
  providerStrategies: {},
  quotaVisibility: {},
  comboStrategy: "fallback",
  comboStickyRoundRobinLimit: 1,
  comboStrategies: {},
  capacityAdapter: {
    vision: { enabled: true, roundRobin: false, models: [] },
    pdf: { enabled: false, roundRobin: false, models: [] },
    audioInput: { enabled: true, roundRobin: false, models: [] },
    videoInput: { enabled: false, roundRobin: false, models: [] },
  },
  requireLogin: true,
  sessionEpoch: 0,
  ssoAdminEmails: [],
  ssoAdminGroups: [],
  requireApiKey: true,
  tunnelDashboardAccess: true,
  authMode: "password",
  ssoType: "oidc",
  oidcIssuerUrl: "",
  oidcClientId: "",
  oidcClientSecret: "",
  oidcScopes: "openid profile email",
  oidcLoginLabel: "Sign in with OIDC",
  samlEntryPoint: "",
  samlIssuer: "urn:proxyroute:sp",
  samlCert: "",
  samlLoginLabel: "Sign in with SAML SSO",
  samlAttributeEmail: "email",
  samlAttributeName: "name",
  enableObservability: process.env.OBSERVABILITY_ENABLED !== "false",
  debugBodyLoggingUntil: null,
  observabilityMaxRecords: 200,
  observabilityBatchSize: 20,
  observabilityFlushIntervalMs: 5000,
  observabilityMaxJsonSize: 5,
  outboundProxyEnabled: false,
  outboundProxyUrl: "",
  outboundNoProxy: "",
  mitmRouterBaseUrl: DEFAULT_MITM_ROUTER_BASE,
  dnsToolEnabled: {},
  compressionProfile: "custom",
  rtkEnabled: true,
  headroomEnabled: false,
  headroomUrl: DEFAULT_HEADROOM_URL,
  headroomCompressUserMessages: false,
  headroomTimeoutMs: 3000,
  cavemanEnabled: false,
  cavemanLevel: "full",
  ponytailEnabled: false,
  ponytailLevel: "full",
  // User-authored system prompt, injected independently of the built-in savers.
  customPromptEnabled: false,
  customPrompt: "",
  // REA allow: replace built-in security-policy paragraphs with REA guidance.
  reaAllowEnabled: false,
  pxpipeEnabled: false,
  pxpipeAutoInstall: true,
  pxpipeMinChars: 25000,
  pxpipeTimeoutMs: 15000,
  // Per-provider user header overrides applied at dispatch: { [providerId]: { headers: {..} } }
  providerOverrides: {},
};

async function readRaw() {
  const db = await getAdapter();
  const row = db.get(`SELECT id, data FROM settings WHERE id = 1`);
  return row ? decodeConfig(db, "settings", row) : {};
}

// Merge raw settings with defaults; backward-compat for missing keys
export function mergeWithDefaults(raw) {
  const merged = { ...DEFAULT_SETTINGS, ...(raw || {}) };
  if (!raw?.ssoType && merged.authMode === "saml") merged.ssoType = "saml";
  merged.auditRetentionDays = logRetentionDays(merged.auditRetentionDays);
  for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
    if (merged[key] === undefined) {
      if (
        key === "outboundProxyEnabled" &&
        typeof merged.outboundProxyUrl === "string" &&
        merged.outboundProxyUrl.trim()
      ) {
        merged[key] = true;
      } else {
        merged[key] = defVal;
      }
    }
  }
  if (merged.capacityAdapter && typeof merged.capacityAdapter === "object") {
    for (const capKey of Object.keys(merged.capacityAdapter)) {
      const entry = merged.capacityAdapter[capKey];
      if (Array.isArray(entry?.models)) {
        entry.models = entry.models.map((m) =>
          m === "oc/mimo-v2.5-free" ? "oc/mimo-v2.6-flash-free" : m
        );
      }
    }
  }
  if (!isCompressionProfile(merged.compressionProfile)) merged.compressionProfile = "custom";
  return Object.assign(merged, COMPRESSION_PROFILES[merged.compressionProfile]);
}

export async function getSettings() {
  const raw = await readRaw();
  return mergeWithDefaults(raw);
}

function ssoSessionPolicy(raw) {
  const { authMode, ssoType, ssoAdminEmails, ssoAdminGroups, samlAttributeEmail, samlAttributeGroups,
    oidcIssuerUrl, oidcClientId, oidcClientSecret, oidcScopes, samlEntryPoint, samlCert, samlIssuer } = {
    ...DEFAULT_SETTINGS, ...raw,
  };
  const trim = (value) => typeof value === "string" ? value.trim() : "";
  // Group IDs are case sensitive in the role mapper; only email addresses fold case.
  return JSON.stringify([
    authMode, raw.ssoType || (authMode === "saml" ? "saml" : ssoType),
    (normalizeRoleList(ssoAdminEmails, true) || []).sort(),
    (normalizeRoleList(ssoAdminGroups) || []).sort(),
    samlAttributeEmail || DEFAULT_SETTINGS.samlAttributeEmail, samlAttributeGroups || "groups",
    trim(oidcIssuerUrl).replace(/\/+$/, ""), trim(oidcClientId), trim(oidcClientSecret), trim(oidcScopes) || DEFAULT_SETTINGS.oidcScopes,
    samlEntryPoint, samlCert, samlIssuer,
  ]);
}

// Atomic read-merge-write inside transaction (prevents losing concurrent updates)
export async function updateSettings(updates, { revokeSessions = false, providerRouting, expectedSessionEpoch, initializePassword = false } = {}) {
  const db = await getAdapter();
  let next;
  db.transaction(function () {
    const deriveUpdates = typeof updates === "function";
    // Serialize password provisioning before publishing its file.
    if (deriveUpdates) db.run("UPDATE settings SET data = data WHERE id = 1");
    const row = db.get(`SELECT id, data FROM settings WHERE id = 1`);
    const current = row ? decodeConfig(db, "settings", row) : {};
    if (expectedSessionEpoch !== undefined && sessionEpoch(current) !== expectedSessionEpoch) return;
    const patch = deriveUpdates ? updates(current) : updates;
    if (!patch) return;
    next = { ...current, ...patch, sessionEpoch: current.sessionEpoch ?? 0 };
    if (next.adminFactor && next.requireLogin === false) throw Object.assign(
      new Error("Disable two-factor authentication before disabling login."), { code: "PUBLIC_API_POLICY" });
    if (process.env.PROXYROUTE_PUBLIC_HOST) {
      const problem = ingress.publicPolicyError({ ...DEFAULT_SETTINGS, ...next });
      if (problem) throw Object.assign(new Error(problem), { code: "PUBLIC_API_POLICY" });
    }
    if (Object.hasOwn(patch, "password") && patch.generatedPasswordPending !== true) {
      delete next.generatedPasswordPending;
    }
    if (providerRouting) {
      const { provider, strategy, stickyLimit } = providerRouting;
      const strategies = { ...current.providerStrategies };
      const override = { ...strategies[provider] };
      delete override.fallbackStrategy;
      delete override.stickyRoundRobinLimit;
      if (strategy) override.fallbackStrategy = strategy;
      if (strategy === "round-robin") override.stickyRoundRobinLimit = stickyLimit;
      if (Object.keys(override).length) strategies[provider] = override;
      else delete strategies[provider];
      next.providerStrategies = strategies;
    }
    if (revokeSessions || (Object.hasOwn(patch, "password") && !initializePassword) || ssoSessionPolicy(current) !== ssoSessionPolicy(next)) {
      next.sessionEpoch = nextSessionEpoch(current);
    }
    db.run(
      `INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data`,
      [encodeConfig(db, "settings", 1, next)],
    );
  });
  return next ? mergeWithDefaults(next) : null;
}

// Record the public policy once, so a later release cannot change it silently. An installation that
// already serves the public API to existing keys keeps running without limits until an
// administrator chooses them; every other installation starts with the protective defaults.
export async function ensurePublicPolicy() {
  const db = await getAdapter();
  const saved = await updateSettings(current => {
    if (current.publicPolicy) return null;
    const serving = process.env.PROXYROUTE_PUBLIC_HOST && db.get("SELECT 1 AS found FROM apiKeys LIMIT 1");
    return { publicPolicy: { ...(serving ? ingress.unlimited : ingress.defaults) } };
  });
  return (saved ?? await getSettings()).publicPolicy;
}

export async function isCloudEnabled() {
  const settings = await getSettings();
  return settings.cloudEnabled === true;
}

export async function getCloudUrl() {
  const settings = await getSettings();
  return (
    settings.cloudUrl ||
    process.env.CLOUD_URL ||
    process.env.NEXT_PUBLIC_CLOUD_URL ||
    ""
  );
}

// A configuration file must never transfer control of the destination host.
const hostSettings = new Set([
  "adminFactor", "pendingFactor", "publicPolicy", "password", "generatedPasswordPending", "sessionEpoch", "debugBodyLoggingUntil",
  "requireLogin", "requireApiKey", "authMode", "baseUrl", "cloudEnabled", "cloudUrl",
  "tunnelEnabled", "tunnelDashboardAccess", "tunnelUrl", "tunnelProvider",
  "tailscaleEnabled", "tailscaleUrl", "mitmSudoEncrypted", "mitmEnabled", "dnsToolEnabled",
  "resetCreditAutoUse", "claudeAutoPing", "codexAutoPing",
]);
const hostOnly = name => hostSettings.has(name) || /^(oidc|saml|sso)/i.test(name);
const portable = settings => Object.fromEntries(Object.entries(settings).filter(([name]) =>
  !hostOnly(name) && name !== "currentPassword" && name !== "newPassword"));

export async function exportSettings() {
  return portable(await readRaw());
}

export function restoredSettings(db, incoming) {
  const row = db.get("SELECT id, data FROM settings WHERE id = 1");
  const current = row ? decodeConfig(db, "settings", row) : {};
  const local = Object.fromEntries(Object.entries(current).filter(([name]) => hostOnly(name)));
  return { ...portable(incoming), ...local, debugBodyLoggingUntil: null, sessionEpoch: nextSessionEpoch(current) };
}

// Closing the old window and publishing its replacement must commit together.
export async function updateDebugCaptureWindow(until) {
  if (until && process.env.PROXYROUTE_PUBLIC_HOST) throw new Error("Body capture is disabled in public API mode");
  const db = await getAdapter();
  db.transaction(() => {
    endCaptureWindow(db);
    db.run(`INSERT INTO settings(id,data) VALUES(1,?)
      ON CONFLICT(id) DO UPDATE SET data=json_set(settings.data,'$.debugBodyLoggingUntil',?)`, [encodeConfig(db, "settings", 1, { debugBodyLoggingUntil: until }), until]);
  });
}
