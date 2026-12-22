import { maskSettingsMetadata, publicScalars as fields } from "./secretMasking.js";

// New persisted settings are private until a dashboard consumer needs them.
const scalarFields = [
  "cloudEnabled", "tunnelEnabled", "tunnelProvider", "tunnelUrl", "tailscaleEnabled", "tailscaleUrl",
  "tunnelDashboardAccess", "requireLogin", "requireApiKey", "generatedPasswordPending",
  "authMode", "ssoType", "ssoAccess", "oidcIssuerUrl", "oidcClientId", "oidcScopes", "oidcLoginLabel",
  "samlEntryPoint", "samlIssuer", "samlCert", "samlLoginLabel", "samlAttributeEmail",
  "samlAttributeName", "samlAttributeGroups", "enableObservability", "auditRetentionDays",
  "debugBodyLoggingUntil", "observabilityMaxRecords", "observabilityBatchSize",
  "observabilityFlushIntervalMs", "observabilityMaxJsonSize", "outboundProxyEnabled",
  "outboundProxyUrl", "outboundNoProxy", "mitmRouterBaseUrl", "mitmEnabled",
  "fallbackStrategy", "stickyRoundRobinLimit", "comboStrategy", "comboStickyRoundRobinLimit",
  "compressionProfile", "rtkEnabled", "headroomEnabled", "headroomUrl", "headroomTimeoutMs",
  "headroomCompressUserMessages", "headroomCodeAware", "headroomKompress",
  "cavemanEnabled", "cavemanLevel", "ponytailEnabled", "ponytailLevel", "customPromptEnabled",
  "customPrompt", "reaAllowEnabled", "pxpipeEnabled", "pxpipeAutoInstall", "pxpipeMinChars", "pxpipeTimeoutMs",
];
const record = value => value && typeof value === "object" && !Array.isArray(value);
const strings = value => Array.isArray(value) ? value.filter(item => typeof item === "string") : [];
const entries = (value, project) => Object.fromEntries(Object.entries(record(value) ? value : {})
  .filter(([, item]) => record(item)).map(([key, item]) => [key, project(item)]));
const switches = value => Object.fromEntries(Object.entries(record(value) ? value : {})
  .filter(([, item]) => typeof item === "boolean"));

export function dashboardSettings(settings) {
  const result = fields(settings, scalarFields);
  result.publicApiHost = process.env.PROXYROUTE_PUBLIC_HOST || null;
  result.oidcConfigured = !!(result.oidcIssuerUrl && result.oidcClientId && settings.oidcClientSecret);
  for (const name of ["ssoAdminEmails", "ssoAdminGroups", "ssoAllowedEmails", "ssoAllowedDomains", "ssoAllowedGroups"]) result[name] = strings(settings[name]);
  result.providerOverrides = entries(settings.providerOverrides, item => ({ headers: item.headers }));
  result.providerStrategies = entries(settings.providerStrategies, item =>
    fields(item, ["fallbackStrategy", "stickyRoundRobinLimit"]));
  result.comboStrategies = entries(settings.comboStrategies, item => fields(item, [
    "fallbackStrategy", "stickyRoundRobinLimit", "judgeModel", "routerModel", "smartPolicy",
    "sessionSticky", "confidenceThreshold",
  ]));
  result.providerThinking = entries(settings.providerThinking, item => fields(item, ["mode"]));
  result.capacityAdapter = entries(settings.capacityAdapter, item => ({
    ...fields(item, ["enabled"]), models: strings(item.models),
  }));
  result.quotaVisibility = entries(settings.quotaVisibility, item => ({ hidden: strings(item.hidden) }));
  result.dnsToolEnabled = switches(settings.dnsToolEnabled);
  for (const name of ["claudeAutoPing", "codexAutoPing"]) {
    const config = settings[name];
    if (!record(config)) continue;
    result[name] = {
      enabled: config.enabled === true,
      connections: switches(config.connections),
      schedules: entries(config.schedules, item =>
        fields(item, ["enabled", "anchor", "timezone", "windowHours", "slotsPerDay"])),
    };
  }
  return maskSettingsMetadata(result);
}
