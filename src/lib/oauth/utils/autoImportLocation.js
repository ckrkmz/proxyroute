import { NextResponse } from "next/server";
import { isDirectLoopbackPeer } from "@/dashboardGuard";

// Auto-import reads the home directory of the machine running ProxyRoute. When the
// dashboard is opened from another computer, a miss there says nothing about the
// browser's computer, so failed lookups are flagged for the modal to explain.
export function noteServerSideSearch(handler) {
  return async (request, ...rest) => {
    const response = await handler(request, ...rest);
    if (!request?.headers || isDirectLoopbackPeer(request)) return response;
    let body;
    try { body = await response.clone().json(); } catch { return response; }
    if (!body || body.found !== false) return response;
    return NextResponse.json({ ...body, searchedOnServer: true }, { status: response.status });
  };
}
