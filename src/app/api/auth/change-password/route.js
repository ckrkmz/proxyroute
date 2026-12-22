import { withAudit } from "@/lib/observability/auditRoute.js";
import bcrypt from "bcryptjs";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { isLocalPasswordSetup } from "@/dashboardGuard";
import { getDashboardAuthSession, setDashboardAuthCookie } from "@/lib/auth/dashboardSession";
import { removeInitialPasswordFile, validateNewPassword } from "@/lib/auth/dashboardPassword";
import { ADMIN } from "@/lib/auth/dashboardRoles";
import { updateSettings } from "@/lib/localDb";
import { audit, auditActor } from "@/lib/observability/audit";

const error = (message, status) => NextResponse.json({ error: message }, {
  status, headers: { "Cache-Control": "no-store" },
});

async function postHandler(request) {
  if (!isLocalPasswordSetup(request)) return error("Change the initial password from a local connection.", 403);
  const cookieStore = await cookies();
  const session = await getDashboardAuthSession(cookieStore.get("auth_token")?.value);
  if (session?.role !== ADMIN || session.mustChangePassword !== true) {
    return error("Sign in locally to change the initial password.", 403);
  }
  const body = await request.json().catch(() => null);
  if (!body || Object.keys(body).length !== 1 || !Object.hasOwn(body, "newPassword")) {
    return error("Only the new password can be submitted here.", 400);
  }
  const problem = validateNewPassword(body.newPassword);
  if (problem) return error(problem, 400);

  const password = await bcrypt.hash(body.newPassword, 10);
  const identity = await auditActor(request);
  const settings = await updateSettings({ password }, { expectedSessionEpoch: session.sessionEpoch });
  if (!settings) return error("The session has changed. Sign in again.", 409);
  removeInitialPasswordFile();
  await audit(request, "password.change", { identity });
  await setDashboardAuthCookie(cookieStore, request, { role: ADMIN }, settings);
  return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
}

export const POST = withAudit("password.change", postHandler);
