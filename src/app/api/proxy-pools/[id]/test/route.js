import { NextResponse } from "next/server";
import { getProxyPoolById, updateProxyPool } from "@/models";
import { testProxyUrl } from "@/lib/network/proxyTest";
import { fetchProviderUrl, providerUrlPolicyError } from "@/lib/network/providerUrlPolicy";
import { buildRelayHeaders, RELAY_POOL_TYPES } from "@/lib/network/relayAuth.js";

async function testVercelRelay(relayUrl, relaySecret, timeoutMs = 10000) {
  const controller = new AbortController();
  const startedAt = Date.now();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    if (relaySecret && new URL(relayUrl).protocol !== "https:") {
      throw new Error("Authenticated relay URL must use HTTPS");
    }
    const res = await fetchProviderUrl(relayUrl, {
      method: "GET",
      headers: buildRelayHeaders("https://httpbin.org/get", "GET", relaySecret),
      redirect: "manual",
      signal: controller.signal,
    });
    await res.body?.cancel();
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      elapsedMs: Date.now() - startedAt,
    };
  } catch (err) {
    if (providerUrlPolicyError(err)) throw err;
    return {
      ok: false,
      status: 500,
      error: err?.name === "AbortError" ? "Relay test timed out" : (err?.message || String(err)),
    };
  } finally {
    clearTimeout(timer);
  }
}

// POST /api/proxy-pools/[id]/test - Test proxy pool entry
export async function POST(request, { params }) {
  try {
    const { id } = await params;
    const proxyPool = await getProxyPoolById(id);

    if (!proxyPool) {
      return NextResponse.json({ error: "Proxy pool not found" }, { status: 404 });
    }

    const result = RELAY_POOL_TYPES.has(proxyPool.type)
      ? await testVercelRelay(proxyPool.proxyUrl, proxyPool.relaySecret)
      // The proxy itself can be private. Only contact the fixed HTTPS test target through it.
      : await testProxyUrl({ proxyUrl: proxyPool.proxyUrl, redirect: "manual" });
    const now = new Date().toISOString();

    await updateProxyPool(id, {
      testStatus: result.ok ? "active" : "error",
      lastTestedAt: now,
      lastError: result.ok ? null : (result.error || `Proxy test failed with status ${result.status}`),
      isActive: result.ok,
    });

    return NextResponse.json({
      ok: result.ok,
      status: result.status,
      statusText: result.statusText || null,
      error: result.error || null,
      elapsedMs: result.elapsedMs || 0,
      testedAt: now,
    });
  } catch (error) {
    const blocked = providerUrlPolicyError(error);
    if (blocked) return NextResponse.json({ error: blocked }, { status: 400 });
    console.log("Error testing proxy pool:", error);
    return NextResponse.json({ error: "Failed to test proxy pool" }, { status: 500 });
  }
}
