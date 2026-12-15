import { isMaskedUrl, MaskedSecretError, restoreUrlUserinfo } from "@/lib/secretMasking.js";
import { getSettings } from "@/lib/localDb";
import { NextResponse } from "next/server";
import { testProxyUrl } from "@/lib/network/proxyTest";

export async function POST(request) {
  try {
    const body = await request.json();
    const proxyUrl = isMaskedUrl(body?.proxyUrl)
      ? restoreUrlUserinfo(body.proxyUrl, (await getSettings()).outboundProxyUrl) : body?.proxyUrl;
    const result = await testProxyUrl({
      proxyUrl,
      testUrl: body?.testUrl,
      timeoutMs: body?.timeoutMs,
    });

    if (result?.ok) {
      return NextResponse.json(result);
    }

    const status = typeof result?.status === "number" ? result.status : 500;
    return NextResponse.json({ ok: false, error: result?.error || "Proxy test failed" }, { status });
  } catch (err) {
    if (err instanceof MaskedSecretError) return NextResponse.json({ ok: false, error: err.message }, { status: 400 });
    const message = err?.name === "AbortError" ? "Proxy test timed out" : (err?.message || String(err));
    return NextResponse.json({ ok: false, error: message }, { status: 500 });
  }
}
