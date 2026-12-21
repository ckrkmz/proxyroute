import { NextResponse } from "next/server";
import { getRegistry } from "../coworkRegistry.js";

export async function GET(request) {
  try {
    const force = new URL(request.url).searchParams.get("refresh") === "1";
    return NextResponse.json(await getRegistry(force));
  } catch {
    return NextResponse.json({ error: "Registry unavailable", servers: [], total: 0 }, { status: 502 });
  }
}
