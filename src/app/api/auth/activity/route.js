import { getDashboardAuthSession, touchDashboardAuthSession } from "@/lib/auth/dashboardSession";

export async function POST(request) {
  const token = request.cookies.get("auth_token")?.value;
  const session = token ? await getDashboardAuthSession(token) : null;
  const valid = !token || (session && !session.mustChangePassword && await touchDashboardAuthSession(session));
  return new Response(null, { status: valid ? 204 : 401, headers: { "Cache-Control": "no-store" } });
}
