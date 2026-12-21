import { requireDashboardAdmin } from "@/dashboardGuard";
import { getDashboardAuthSession } from "@/lib/auth/dashboardSession";
import { dashboardCookieTransport } from "@/lib/auth/cookieTransport";
import { getAdapter } from "@/lib/db/driver";
import { DATA_DIR } from "@/lib/db/paths";
import { getSettings } from "@/lib/db/repos/settingsRepo";
import { securityOverview } from "@/lib/observability/securityOverview";

function reply(body, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

export async function GET(request) {
  try {
    const session = await getDashboardAuthSession(request.cookies.get("auth_token")?.value);
    if (!session) return reply({ error: "Sign in to view security checks." }, 401);
    if (session.role !== "admin" || session.mustChangePassword ||
        await requireDashboardAdmin(request, { requireCredential: true, verifiedSession: session })) {
      return reply({ error: "Administrator session required." }, 403);
    }
    return reply(await securityOverview({
      settings: await getSettings(), db: await getAdapter(), directory: DATA_DIR,
      transport: dashboardCookieTransport(request),
    }));
  } catch {
    return reply({ error: "Security checks unavailable." }, 503);
  }
}
