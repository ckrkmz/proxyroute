import { describeAudit } from "@/lib/observability/audit.js";
import { withAudit } from "@/lib/observability/auditRoute.js";
import { NextResponse } from "next/server";
import { createProxyPool } from "@/models";
import { buildRelayAuthSource, createRelaySecret, toProxyPoolResponse } from "@/lib/network/relayAuth.js";

const VERCEL_API = "https://api.vercel.com";

// Relay function source code deployed to Vercel
// Forwards requests to target URL specified in x-relay-target header
const RELAY_FUNCTION_CODE = `
export const config = { runtime: "edge" };

export default async function handler(req) {
  const { url, status } = await resolveRelayTarget(req.method, req.headers);
  if (!url) return new Response(null, { status });

  const headers = new Headers(req.headers);
  for (const name of relayControlHeaders) headers.delete(name);
  const response = await fetch(url, {
    method: req.method,
    headers,
    redirect: "manual",
    body: req.method !== "GET" && req.method !== "HEAD" ? req.body : undefined,
    duplex: "half",
  });

  return new Response(response.body, {
    status: response.status,
    headers: response.headers,
  });
}
`;

async function pollDeployment(deploymentId, token, maxMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const res = await fetch(`${VERCEL_API}/v13/deployments/${encodeURIComponent(deploymentId)}`, {
      redirect: "error",
      headers: { Authorization: `Bearer ${token}` },
    });
    const data = await res.json();
    if (data.readyState === "READY") return data;
    if (data.readyState === "ERROR" || data.readyState === "CANCELED") {
      throw new Error(`Deployment failed: ${data.readyState}`);
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("Deployment timed out");
}

// POST /api/proxy-pools/vercel-deploy
async function postHandler(request) {
  try {
    const body = await request.json();
    const vercelToken = body.vercelToken;
    const projectName = body.projectName?.trim() || `relay-${Date.now().toString(36)}`;

    if (!vercelToken || !/^[a-z0-9][a-z0-9._-]{0,99}$/.test(projectName)) {
      return NextResponse.json({ error: "Invalid Vercel token or project name" }, { status: 400 });
    }

    const relaySecret = createRelaySecret();

    // Deploy relay function to Vercel
    const deployRes = await fetch(`${VERCEL_API}/v13/deployments`, {
      redirect: "error",
      method: "POST",
      headers: {
        Authorization: `Bearer ${vercelToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: projectName,
        files: [
          {
            file: "api/relay.js",
            data: buildRelayAuthSource(relaySecret) + RELAY_FUNCTION_CODE,
          },
          {
            file: "package.json",
            data: JSON.stringify({ name: projectName, version: "1.0.0" }),
          },
          {
            file: "vercel.json",
            data: JSON.stringify({
              rewrites: [{ source: "/(.*)", destination: "/api/relay" }],
            }),
          },
        ],
        projectSettings: {
          framework: null,
        },
        target: "production",
      }),
    });

    if (!deployRes.ok) {
      return NextResponse.json(
        { error: "Failed to create Vercel deployment" },
        { status: deployRes.status }
      );
    }

    const deployment = await deployRes.json();
    const deploymentId = deployment.id || deployment.uid;

    // Disable deployment protection (Vercel Authentication)
    const projectId = deployment.projectId || projectName;
    if (![projectId, deploymentId].every(id => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(id))) {
      return NextResponse.json({ error: "Invalid deployment identity" }, { status: 502 });
    }
    await fetch(`${VERCEL_API}/v9/projects/${encodeURIComponent(projectId)}`, {
      redirect: "error",
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${vercelToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ ssoProtection: null }),
    });

    // Poll until deployment is ready
    const ready = await pollDeployment(deploymentId, vercelToken);
    const deployUrl = `https://${ready.url}`;

    // Create proxy pool entry with type vercel
    const proxyPool = await createProxyPool({
      name: projectName,
      proxyUrl: deployUrl,
      type: "vercel",
      relaySecret,
      noProxy: "",
      isActive: true,
      strictProxy: false,
    });

    describeAudit(request, { target: proxyPool.id });
    return NextResponse.json({ proxyPool: toProxyPoolResponse(proxyPool), deployUrl }, { status: 201 });
  } catch (error) {
    console.log("Error deploying Vercel relay:", error);
    return NextResponse.json({ error: error.message || "Deploy failed" }, { status: 500 });
  }
}

export const POST = withAudit("proxy-pool.deploy", postHandler, { target: "vercel" });
