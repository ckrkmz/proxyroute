import { describeAudit } from "@/lib/observability/audit.js";
import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { createProxyPool } from "@/models";
import { buildRelayAuthSource, createRelaySecret, toProxyPoolResponse } from "@/lib/network/relayAuth.js";
import { buildCloudflareWorkerUploadRequest } from "@/lib/cloudflare-worker-upload";

// Relay worker source code deployed to Cloudflare
const RELAY_WORKER_CODE = `
export default {
  async fetch(request, env, ctx) {
    const { url, status } = await resolveRelayTarget(request.method, request.headers);
    if (!url) return new Response(null, { status });

    const newRequestInit = {
      method: request.method,
      headers: new Headers(request.headers),
      redirect: "manual",
    };

    if (request.method !== "GET" && request.method !== "HEAD") {
      newRequestInit.body = request.body;
      newRequestInit.duplex = "half";
    }

    for (const name of relayControlHeaders) newRequestInit.headers.delete(name);

    try {
      const response = await fetch(url, newRequestInit);
      return new Response(response.body, {
        status: response.status,
        headers: response.headers,
      });
    } catch (error) {
      return new Response(JSON.stringify({ error: error.message }), {
        status: 502,
        headers: { "content-type": "application/json" },
      });
    }
  },
};
`;

// POST /api/proxy-pools/cloudflare-deploy
async function postHandler(request) {
  try {
    const body = await request.json();
    const accountId = body.accountId?.trim();
    const apiToken = body.apiToken?.trim();
    const projectName = body.projectName?.trim() || `relay-${Date.now().toString(36)}`;

    if (!accountId || !apiToken || !/^[a-zA-Z0-9_-]{1,64}$/.test(accountId) || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(projectName)) {
      return NextResponse.json({ error: "Invalid Cloudflare account, token or worker name" }, { status: 400 });
    }

    const relaySecret = createRelaySecret();

    // 1. Upload Worker Script
    const workerScriptUrl = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/scripts/${encodeURIComponent(projectName)}`;

    const { body: uploadBody, contentType: uploadContentType } = buildCloudflareWorkerUploadRequest({
      scriptName: "index.js",
      scriptContent: buildRelayAuthSource(relaySecret) + RELAY_WORKER_CODE,
      bindings: [],
      metadata: {
        compatibility_date: "2024-03-20",
        observability: { enabled: true },
      },
    });

    const uploadRes = await fetch(workerScriptUrl, {
      redirect: "error",
      method: "PUT",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": uploadContentType,
      },
      body: uploadBody,
    });

    if (!uploadRes.ok) {
      return NextResponse.json(
        { error: "Failed to upload Worker to Cloudflare" },
        { status: uploadRes.status }
      );
    }

    // 2. Enable workers.dev subdomain for the script
    const enableSubdomainRes = await fetch(`${workerScriptUrl}/subdomain`, {
      redirect: "error",
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ enabled: true }),
    });

    if (!enableSubdomainRes.ok) {
      const err = await enableSubdomainRes.json().catch(() => ({}));
      console.error("Cloudflare subdomain enable error:", err);
      // We don't fail completely here, just continue
    }

    // 3. Get the workers.dev subdomain for the account to construct the final URL
    let deployUrl = "";
    const subdomainRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/subdomain`, {
      redirect: "error",
      method: "GET",
      headers: {
        Authorization: `Bearer ${apiToken}`,
        "Content-Type": "application/json",
      },
    });

    if (subdomainRes.ok) {
      const subdomainData = await subdomainRes.json();
      if (subdomainData.result && subdomainData.result.subdomain) {
        deployUrl = `https://${projectName}.${subdomainData.result.subdomain}.workers.dev`;
      }
    }

    if (!deployUrl) {
       return NextResponse.json(
        { error: "Worker deployed but failed to retrieve workers.dev subdomain. Make sure you have setup a workers.dev subdomain in Cloudflare Dashboard." },
        { status: 400 }
      );
    }

    // Create proxy pool entry with type cloudflare
    const proxyPool = await createProxyPool({
      name: projectName,
      proxyUrl: deployUrl,
      type: "cloudflare",
      relaySecret,
      noProxy: "",
      isActive: true,
      strictProxy: false,
    });

    describeAudit(request, { target: proxyPool.id });
    return NextResponse.json({ proxyPool: toProxyPoolResponse(proxyPool), deployUrl }, { status: 201 });
  } catch (error) {
    console.log("Error deploying Cloudflare relay:", error);
    return NextResponse.json({ error: error.message || "Deploy failed" }, { status: 500 });
  }
}

export const POST = withAudit("proxy-pool.deploy", postHandler, { target: "cloudflare" });
