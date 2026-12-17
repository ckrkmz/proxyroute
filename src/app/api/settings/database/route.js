import { audit, auditActor } from "@/lib/observability/audit";
import { NextResponse } from "next/server";
import { exportDb, getSettings, importDb } from "@/lib/localDb";
import { openConfiguration, validBackupPassword } from "@/lib/db/helpers/configurationBackup";
import { exportConfigurationSummary } from "@/lib/db/repos/configurationSummary";
import { applyOutboundProxyEnv } from "@/lib/network/outboundProxy";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";

const reply = (data, status = 200) => NextResponse.json(data, { status, headers: { "Cache-Control": "no-store" } });
const limit = 24 * 1024 * 1024;

async function readBody(request) {
  if (Number(request.headers.get("content-length")) > limit) throw new Error();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.body) {
    length += chunk.length;
    if (length > limit) throw new Error();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export async function GET() {
  return reply({ error: "Use the dashboard to export a configuration summary or encrypted backup." }, 405);
}

async function processRequest(body) {
  const { action, password, backupPassword, archive } = body;
  if (typeof password !== "string" || !(await verifyDashboardPassword(password))) {
    return reply({ error: "Invalid dashboard password" }, 401);
  }
  if (action === "summary") {
    try { return reply(await exportConfigurationSummary()); }
    catch { return reply({ error: "Cannot create the configuration summary." }, 500); }
  }
  if (action === "import" && archive?.format === "proxyroute-configuration-summary-v1") {
    return reply({ error: "A configuration summary cannot be restored. Select an encrypted backup." }, 400);
  }
  if (!validBackupPassword(backupPassword) || (action === "export" && password === backupPassword)) {
    return reply({ error: "Use a separate backup password of at least 16 characters." }, 400);
  }
  if (action === "export") {
    try { return reply(await exportDb(backupPassword)); }
    catch { return reply({ error: "Cannot export configuration. Check database integrity and try again." }, 500); }
  }
  if (action !== "import") return reply({ error: "Expected an encrypted configuration backup." }, 400);

  let payload;
  try { payload = await openConfiguration(backupPassword, archive); }
  catch { return reply({ error: "Invalid backup, unsupported format or incorrect backup password." }, 400); }
  try { await importDb(payload); }
  catch (error) {
    const message = /^(Metered|Rotated|Changed gateway) keys require a full SQLite backup/.test(error.message)
      ? "Metered keys or changes to gateway key identities or access permissions require a full SQLite restore." : "Cannot import this configuration.";
    return reply({ error: message }, 400);
  }
  try { applyOutboundProxyEnv(await getSettings()); }
  catch { console.warn("[Settings] Could not apply proxy settings after import"); }
  return reply({ success: true });
}

export async function POST(request) {
  const identity = await auditActor(request);
  let body, response;
  try {
    body = await readBody(request);
    response = await processRequest(body);
  } catch { response = reply({ error: "Invalid or oversized backup request." }, 400); }
  const action = body?.action === "summary" ? "db.summary" : body?.action === "export" ? "db.export" : "db.import";
  await audit(request, action, { identity, result: response.ok ? "success" : "failure" });
  return response;
}
