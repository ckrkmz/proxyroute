import { requireDashboardAdmin } from "@/dashboardGuard";
import { getAuditRetention, listAuditEntries, setAuditRetention } from "@/lib/db/index.js";
import { validAuditRetention } from "@/lib/db/logRetention.js";
import { withAudit } from "@/lib/observability/auditRoute.js";

const noStore = { "Cache-Control": "no-store" };

export async function GET(request) {
  const denied = await requireDashboardAdmin(request, { requireCredential: true });
  if (denied) return denied;
  const params = new URL(request.url).searchParams;
  const page = Number(params.get("page") ?? 1);
  const pageSize = Number(params.get("pageSize") ?? 25);
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 100 ||
      !Number.isSafeInteger(page * pageSize)) return Response.json({ error: "Invalid pagination" }, { status: 400 });
  const dates = {};
  for (const name of ["startDate", "endDate"]) {
    if (!params.has(name)) continue;
    const at = Date.parse(params.get(name));
    if (!Number.isFinite(at)) return Response.json({ error: "Invalid date" }, { status: 400 });
    dates[name] = new Date(at).toISOString();
  }
  const rows = await listAuditEntries({ ...dates, action: params.get("action"), actor: params.get("actor"), page, pageSize });
  return Response.json({ entries: rows.slice(0, pageSize).map(r => ({ ...r, detail: JSON.parse(r.detail) })),
    page, hasNext: rows.length > pageSize, retention: await getAuditRetention() }, { headers: noStore });
}

// Retention has its own route: general settings and configuration imports cannot change it.
async function patchHandler(request) {
  const denied = await requireDashboardAdmin(request, { requireCredential: true });
  if (denied) return denied;
  const days = (await request.json().catch(() => null))?.retentionDays;
  if (!validAuditRetention(days)) {
    const { min, max } = await getAuditRetention();
    return Response.json({ error: `retentionDays must be an integer from ${min} to ${max}` }, { status: 400 });
  }
  await setAuditRetention(days);
  return Response.json({ retention: await getAuditRetention() }, { headers: noStore });
}

export const PATCH = withAudit("audit.retention", patchHandler);
