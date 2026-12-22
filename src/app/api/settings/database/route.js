import { withAudit } from "@/lib/observability/auditRoute.js";
import { audit, auditActor } from "@/lib/observability/audit";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { openConfiguration, validBackupPassword } from "@/lib/db/helpers/configurationBackup";
import { exportConfigurationSummary } from "@/lib/db/repos/configurationSummary";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { managementError, managementJson, withManagementRoute } from "@/lib/http/managementRoute.js";
import { isJsonObject, readJsonObject } from "@/lib/http/requestValidation.js";

const invalidBackupRequest = "Invalid or oversized backup request.";
const backupBodyOptions = {
  maxBytes: 24 * 1024 * 1024,
  requireJson: false,
  invalidMessage: invalidBackupRequest,
  oversizedMessage: invalidBackupRequest,
  oversizedStatus: 400,
};
const invalidArchive = "Invalid backup, unsupported format or incorrect backup password.";

export const GET = withManagementRoute("database.get", () =>
  managementError("Use the dashboard to export a configuration summary or encrypted backup.", 405));

async function processRequest(body, warn) {
  const { action, password, backupPassword, archive } = body;
  if (typeof password !== "string" || !(await verifyDashboardPassword(password))) {
    return managementError("Invalid dashboard password", 401);
  }
  if (action === "summary") {
    try { return managementJson(await exportConfigurationSummary()); }
    catch { return managementError("Cannot create the configuration summary.", 500); }
  }
  if (action === "import" && isJsonObject(archive) && archive.format === "proxyroute-configuration-summary-v1") {
    return managementError("A configuration summary cannot be restored. Select an encrypted backup.", 400);
  }
  if (!validBackupPassword(backupPassword) || (action === "export" && password === backupPassword)) {
    return managementError("Use a separate backup password of at least 16 characters.", 400);
  }
  if (action === "export") {
    try { return managementJson(await exportDb(backupPassword)); }
    catch { return managementError("Cannot export configuration. Check database integrity and try again.", 500); }
  }
  if (action !== "import") return managementError("Expected an encrypted configuration backup.", 400);
  if (!isJsonObject(archive)) return managementError(invalidArchive, 400);

  let payload;
  try { payload = await openConfiguration(backupPassword, archive); }
  catch { return managementError(invalidArchive, 400); }
  try { await importDb(payload); }
  catch (error) {
    const message = error instanceof Error && /^(Metered|Rotated|Changed gateway) keys require a full SQLite backup/.test(error.message)
      ? "Metered keys or changes to gateway key identities or access permissions require a full SQLite restore." : "Cannot import this configuration.";
    return managementError(message, 400);
  }
  try { applyOutboundProxyEnv(await getSettings()); }
  catch { warn("proxy_settings_after_import_failed"); }
  return managementJson({ success: true });
}

// The dashboard proxy requires an administrator credential for this prefix.
// Retain the existing dashboard password confirmation and pre-import audit identity.
const postHandler = withManagementRoute("database.backup", async (request, { run, warn }) => {
  const identity = await auditActor(request);
  let action = "db.import";
  const response = await run(async () => {
    const body = await readJsonObject(request, backupBodyOptions);
    if (body.action === "summary") action = "db.summary";
    if (body.action === "export") action = "db.export";
    return processRequest(body, warn);
  });
  await audit(request, action, { identity, result: response.ok ? "success" : "failure" });
  return response;
});

export const POST = withAudit("db.transfer", postHandler);
