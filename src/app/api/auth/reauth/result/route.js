export function GET(request) {
  const ok = new URL(request.url).searchParams.get("status") === "verified";
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><title>ProxyRoute verification</title><main><h1>${
      ok ? "Identity verified" : "Verification failed"
    }</h1><p>${ok ? "Return to the original ProxyRoute tab and continue." :
      "Return to the original tab and try again. If it still fails, sign in again using your identity provider."}</p></main></html>`,
    { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'" } }
  );
}
