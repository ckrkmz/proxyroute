import { withAudit } from "@/lib/observability/auditRoute.js";
import { audit, auditActor } from "@/lib/observability/audit";
import { NextResponse } from "next/server";
import { INITIAL_PASSWORD_FILE, resetDashboardPassword } from "@/lib/auth/dashboardPassword";

// Local-only (enforced by dashboardGuard). The password stays on the host.
async function postHandler(request) {
  try {
    const identity = await auditActor(request);
    await resetDashboardPassword();
    await audit(request, "password.change", { identity });
    return NextResponse.json({ success: true, file: INITIAL_PASSWORD_FILE }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
}

export const POST = withAudit("password.change", postHandler);
