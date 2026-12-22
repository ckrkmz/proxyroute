// Dashboard writes that do not need withAudit(), with the reason. The route matrix test
// fails for any other POST, PUT, PATCH or DELETE that is not recorded.
export const auditExemptions = {
  // Recorded by their own flow: setDashboardAuthCookie and setDashboardReauthCookie open the entry.
  "POST /api/auth/login": "session issuance",
  "POST /api/auth/saml/acs": "session issuance",
  "POST /api/auth/reauth": "session issuance",
  // Only affect the caller's own view or session deadline.
  "POST /api/auth/activity": "own session heartbeat",
  "POST /api/locale": "own language",
  "PATCH /api/notifications": "read marker",
  // Probes and conversions: configuration, access and credentials stay as they are.
  "POST /api/auth/oidc/test": "probe",
  "POST /api/auth/saml/test": "probe",
  "POST /api/cli-tools/cowork-mcp-tools": "probe",
  "POST /api/models/test": "probe",
  "POST /api/notifications/channels/test": "probe",
  "POST /api/provider-nodes/validate": "probe",
  "POST /api/providers/[id]/test": "probe",
  "POST /api/providers/[id]/test-models": "probe",
  "POST /api/providers/test-batch": "probe",
  "POST /api/providers/validate": "probe",
  "POST /api/proxy-pools/[id]/test": "probe",
  "POST /api/pxpipe/health": "probe",
  "POST /api/settings/proxy-test": "probe",
  "POST /api/translator/send": "probe",
  "POST /api/translator/translate": "conversion",
  // The connection itself is recorded when it is saved.
  "POST /api/oauth/xiaomi-mimo/login/start": "sign-in step",
  // Protocol traffic of a local MCP client.
  "POST /api/mcp/[plugin]/message": "protocol message",
};
