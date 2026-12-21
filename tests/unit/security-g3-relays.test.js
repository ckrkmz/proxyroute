import { createRequire } from "node:module";
import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createProxyPool: vi.fn(async (data) => ({ id: "pool", ...data })),
  getProxyPools: vi.fn(),
  getProxyPoolById: vi.fn(),
  getProviderConnections: async () => [],
  updateProxyPool: vi.fn(),
  transport: vi.fn(),
}));
vi.mock("@/models", () => mocks);
vi.mock("undici", async (original) => ({ ...await original(), fetch: mocks.transport }));

import { POST as vercel } from "@/app/api/proxy-pools/vercel-deploy/route.js";
import { POST as cloudflare } from "@/app/api/proxy-pools/cloudflare-deploy/route.js";
import { POST as deno } from "@/app/api/proxy-pools/deno-deploy/route.js";
import { POST as netlify } from "@/app/api/proxy-pools/netlify-deploy/route.js";
import { POST as testPool } from "@/app/api/proxy-pools/[id]/test/route.js";
import { GET as listPools } from "@/app/api/proxy-pools/route.js";
import { GET as getPool, PUT as updatePool } from "@/app/api/proxy-pools/[id]/route.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy.js";
import { buildRelayHeaders, createRelaySecret } from "@/lib/network/relayAuth.js";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";

const router = "https://router.example.test";
const relayUrl = "https://relay.example.test/relay";
const target = "https://provider.example.test/api?key=value";
const context = { params: Promise.resolve({ id: "pool" }) };
const bodyRequest = (body, method = "POST") => new Request(router, { method, body: JSON.stringify(body) });
const require = createRequire(import.meta.url);
const token = crypto.randomUUID();

function zipSource(zip) {
  const start = 30 + zip.readUInt16LE(26);
  return zip.toString("utf8", start, start + zip.readUInt32LE(18));
}

// These stubs capture the exact deployed assets and simulate deploy responses.
const platforms = [
  ["vercel", vercel, { vercelToken: token }, [{ id: "deployment" }, {}, { readyState: "READY", url: new URL(relayUrl).host }]],
  ["cloudflare", cloudflare, { accountId: "account", apiToken: token }, [{}, {}, { result: { subdomain: "relay" } }]],
  ["deno", deno, { denoToken: token, orgDomain: "team.example.test" }, [{ id: "app" }, { status: "succeeded" }]],
  ["netlify", netlify, { netlifyToken: token }, [{ id: "site", ssl_url: relayUrl }]],
];

function stubDeploy(platform, responses) {
  let source;
  const queue = [...responses];
  fetch.mockImplementation(async (_url, init) => {
    if (platform === "vercel" && init?.method === "POST") {
      source = JSON.parse(init.body).files.find((f) => f.file.endsWith("relay.js")).data;
    } else if (platform === "cloudflare" && init?.method === "PUT") {
      source = init.body.toString().split("Content-Type: application/javascript+module\r\n\r\n")[1].split(/\r\n------proxyrouteBoundary/)[0];
    } else if (platform === "deno" && init?.body) {
      source ||= Object.values(JSON.parse(init.body).assets || {})[0]?.content;
    }
    if (platform === "netlify") {
      const sha = init?.body && typeof init.body === "string" && JSON.parse(init.body).functions?.relay;
      if (sha) return Response.json({ id: "deploy", required_functions: [sha] });
      if (Buffer.isBuffer(init?.body)) {
        source = zipSource(init.body);
        return Response.json({});
      }
      if (!init?.body) return Response.json({ state: "ready" });
    }
    return Response.json(queue.shift() || {});
  });
  return () => source;
}

function loadHandler(platform, source, upstream) {
  if (platform === "netlify") {
    const exports = {};
    new Function("require", "exports", "fetch", source)(require, exports, upstream);
    return async (req) => {
      const res = await exports.handler({ headers: Object.fromEntries(req.headers), httpMethod: req.method });
      return new Response(res.body, { status: res.statusCode, headers: res.headers });
    };
  }
  if (platform === "deno") {
    let handler;
    new Function("Deno", "fetch", source)({ serve: (fn) => { handler = fn; } }, upstream);
    return handler;
  }
  const handler = new Function("fetch", source.replace("export const config", "const config").replace("export default", "return"))(upstream);
  return platform === "cloudflare" ? handler.fetch : handler;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn());
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe.each(platforms)("%s relay deployment", (platform, deploy, credentials, responses) => {
  it("stores a private per-relay secret and deploys an authenticated HTTP(S) handler", async () => {
    const getSource = stubDeploy(platform, responses);
    const deployed = await deploy(bodyRequest({ ...credentials, projectName: "relay" }));
    expect(deployed.status).toBe(201);
    const { relaySecret } = mocks.createProxyPool.mock.lastCall[0];
    expect(relaySecret).toMatch(/^[a-f0-9]{64}$/);
    expect(await deployed.text()).not.toContain(relaySecret);

    const upstream = vi.fn(async () => new Response("ok"));
    const handler = loadHandler(platform, getSource(), upstream);
    const signed = buildRelayHeaders(target, "GET", relaySecret);
    const send = (headers, method = "GET") => handler(new Request(relayUrl, { headers, method }));
    expect((await send(buildRelayHeaders(target))).status).toBe(401);
    const tampered = new Headers(signed);
    tampered.set("x-relay-path", "/other");
    expect((await send(tampered)).status).toBe(401);
    expect((await send(signed, "HEAD")).status).toBe(401);
    const wrongScheme = new Headers(signed);
    wrongScheme.set("x-relay-target", "file:");
    expect((await send(wrongScheme)).status).toBe(400);
    const stale = buildRelayHeaders(target, "GET", relaySecret, null, Date.now() - 301_000);
    expect((await send(stale)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
    expect((await send(signed)).status).toBe(200);
    expect(upstream).toHaveBeenCalledExactlyOnceWith(target, expect.objectContaining({ redirect: "manual" }));
    for (const name of upstream.mock.lastCall[1].headers.keys()) expect(name).not.toMatch(/^x-relay-/);
  });
});

it("resolves the stored relay secret, signs client traffic, and supports legacy entries", async () => {
  const relaySecret = createRelaySecret();
  mocks.transport.mockImplementation(async () => new Response(null, { status: 200 }));
  for (const secret of [relaySecret, undefined]) {
    mocks.getProxyPoolById.mockResolvedValue({ proxyUrl: relayUrl, type: "vercel", isActive: true, relaySecret: secret });
    const config = await resolveConnectionProxyConfig({ proxyPoolId: "pool" });
    await proxyAwareFetch(target, { method: "POST" }, config);
    const [url, { headers, redirect }] = mocks.transport.mock.lastCall;
    expect(url).toBe(relayUrl);
    expect(redirect).toBe("manual");
    expect(headers.has("x-relay-signature")).toBe(Boolean(secret));
    if (secret) {
      const timestamp = Number(headers.get("x-relay-timestamp"));
      expect(headers.get("x-relay-signature")).toBe(buildRelayHeaders(target, "POST", secret, null, timestamp).get("x-relay-signature"));
    }
  }
});

it("masks the secret in list, details and edit responses and signs proxy pool tests", async () => {
  const relaySecret = createRelaySecret();
  const pool = { id: "pool", proxyUrl: relayUrl, type: "vercel", relaySecret };
  mocks.getProxyPoolById.mockResolvedValue(pool);
  mocks.getProxyPools.mockResolvedValue([pool]);
  mocks.updateProxyPool.mockResolvedValue(pool);
  for (const res of [
    await listPools(new Request(router + "?includeUsage=true")),
    await getPool(new Request(router), context),
    await updatePool(bodyRequest({ name: "Edited" }, "PUT"), context),
  ]) expect(await res.text()).not.toContain(relaySecret);

  fetch.mockResolvedValue(new Response(null, { status: 200 }));
  expect((await testPool(new Request(router), context)).status).toBe(200);
  expect(fetch.mock.lastCall[1].headers.has("x-relay-signature")).toBe(true);
});
