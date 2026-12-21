"use server";

import { NextResponse } from "next/server";
import { assertPublicUrlResolved, getPublicDispatcher } from "@/shared/utils/ssrfGuard.js";
import { approvedMcpTarget } from "../coworkRegistry.js";
import { isLocalRequest } from "@/dashboardGuard";

const TIMEOUT_MS = 8000;

// Probe MCP server: initialize + tools/list. No auth header — works for authless servers.
// OAuth servers return 401, signal client to skip tool listing.
async function probeMcp(url, dispatcher) {
  const headers = {
    "Content-Type": "application/json",
    "Accept": "application/json, text/event-stream",
    "MCP-Protocol-Version": "2025-06-18",
  };
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    // Step 1: initialize
    const initRes = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "proxyroute", version: "1" } },
      }),
      signal: ac.signal,
      redirect: "manual",
      ...(dispatcher && { dispatcher }),
    });
    // Redirects are never followed: the target was checked, the Location was not.
    if (initRes.status >= 300 && initRes.status < 400) {
      return { error: `init redirect ${initRes.status} not followed`, tools: [] };
    }
    if (initRes.status === 401 || initRes.status === 403) {
      return { requiresAuth: true, tools: [] };
    }
    if (!initRes.ok) {
      return { error: `init ${initRes.status}`, tools: [] };
    }
    const sessionId = initRes.headers.get("mcp-session-id") || "";
    await initRes.text().catch(() => {});

    const listHeaders = { ...headers };
    if (sessionId) listHeaders["mcp-session-id"] = sessionId;

    // Step 2: notifications/initialized (required by spec before tools/list)
    await fetch(url, {
      method: "POST",
      headers: listHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} }),
      signal: ac.signal,
      redirect: "manual",
      ...(dispatcher && { dispatcher }),
    }).catch(() => {});

    // Step 3: tools/list
    const listRes = await fetch(url, {
      method: "POST",
      headers: listHeaders,
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      signal: ac.signal,
      redirect: "manual",
      ...(dispatcher && { dispatcher }),
    });
    if (listRes.status >= 300 && listRes.status < 400) {
      return { error: `tools/list redirect ${listRes.status} not followed`, tools: [] };
    }
    if (listRes.status === 401 || listRes.status === 403) {
      return { requiresAuth: true, tools: [] };
    }
    const ct = listRes.headers.get("content-type") || "";
    let parsed;
    if (ct.includes("text/event-stream")) {
      // Parse SSE: each "data: {...}" line is a JSON-RPC message
      const text = await listRes.text();
      const dataLines = text.split("\n").filter((l) => l.startsWith("data:"));
      for (const line of dataLines) {
        try {
          const obj = JSON.parse(line.replace(/^data:\s*/, ""));
          if (obj?.id === 2 && obj.result) { parsed = obj; break; }
        } catch { /* skip */ }
      }
    } else {
      parsed = await listRes.json().catch(() => null);
    }
    const tools = parsed?.result?.tools || [];
    return {
      tools: tools.map((t) => ({ name: t.name, description: t.description || "" })),
    };
  } catch (e) {
    return { error: e.name === "AbortError" ? "timeout" : "MCP probe failed", tools: [] };
  } finally {
    clearTimeout(timer);
  }
}

export async function POST(request) {
  try {
    const { url } = await request.json();
    if (!url || typeof url !== "string") {
      return NextResponse.json({ error: "url required" }, { status: 400 });
    }
    // SSRF guard for remote callers; local host keeps self-hosted MCP servers.
    let target;
    try { target = new URL(url); } catch { return NextResponse.json({ error: "URL not allowed" }, { status: 400 }); }
    if (!["https:", "http:"].includes(target.protocol) || target.username || target.password || target.hash) {
      return NextResponse.json({ error: "URL not allowed" }, { status: 400 });
    }
    const local = isLocalRequest(request) && ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);

    const remote = !local;
    if (remote) {
      try {
        await assertPublicUrlResolved(target.href, { requireResolution: true });
      } catch {
        return NextResponse.json({ error: "URL not allowed" }, { status: 400 });
      }
    }
    // Remote callers connect only to the address the guard approved (no DNS rebinding).
    const approved = await approvedMcpTarget(target, local);
    if (!approved) return NextResponse.json({ error: "URL not allowed" }, { status: 400 });
    if (local && approved.hostname === "localhost") approved.hostname = "127.0.0.1";
    const result = await probeMcp(approved.href, getPublicDispatcher());
    return NextResponse.json(result);
  } catch (e) {
    return NextResponse.json({ error: "MCP registry unavailable", tools: [] }, { status: 500 });
  }
}
