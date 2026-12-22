import { withAudit } from "@/lib/observability/auditRoute.js";
import { managedUpdateConflict } from "@/lib/managedInstall";
import { NextResponse } from "next/server";
import { killAppProcesses } from "@/lib/appUpdater";

// Shutdown app to release file locks for manual update
async function postHandler() {
  const conflict = managedUpdateConflict();
  if (conflict) return conflict;
  try {
    await killAppProcesses();
  } catch { /* best effort */ }

  const response = NextResponse.json({ success: true, message: "Shutting down for manual update..." });

  setTimeout(() => process.exit(0), 500);

  return response;
}

export const POST = withAudit("system.shutdown", postHandler, { required: false });
