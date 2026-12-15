import { readUpdateStatus } from "@/lib/releaseUpdate";
import pkg from "../../../../../../package.json" with { type: "json" };

export const dynamic = "force-dynamic";

// Admin-only (under the ALWAYS_PROTECTED /api/version/update prefix).
export async function GET() {
  return Response.json({ currentVersion: pkg.version, status: readUpdateStatus() });
}
