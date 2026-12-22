import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { isUpdaterInstalled, requestUpdate } from "@/lib/releaseUpdate";

async function postHandler() {
  // Hand off to the root-owned systemd updater, which picks the latest
  // GitHub release itself. Nothing from this request reaches it.
  if (!isUpdaterInstalled()) {
    return NextResponse.json(
      { success: false, code: "updater_missing", message: "Updater is not installed on this host. Run scripts/ops/install-updater.sh as root." },
      { status: 409 }
    );
  }
  try {
    requestUpdate();
  } catch {
    return NextResponse.json({ success: false, message: "Could not queue the update" }, { status: 500 });
  }
  return NextResponse.json({ success: true, mode: "release", message: "Update queued. The service restarts when it is installed." }, { status: 202 });
}

export const POST = withAudit("system.update", postHandler);
