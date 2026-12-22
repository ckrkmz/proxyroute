import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/diskSpace", () => ({ getDiskLevel: () => "ok" }));
const jar = new Map();
vi.mock("next/headers", () => ({ cookies: async () => ({
  get: k => jar.has(k) ? { value: jar.get(k) } : undefined, set: (k, v) => jar.set(k, v), delete: k => jar.delete(k),
}) }));

const dir = mkdtempSync(join(tmpdir(), "audit-trail-"));
let db, repo, token, alice, withAudit, sessionActor;
const load = path => import(/* @vite-ignore */ join(import.meta.dirname, "../../src/app/api", path, "route.js"));

function req(path, method, data, { cookie = alice, headers = {} } = {}) {
  return new NextRequest("https://localhost/api/" + path, {
    method, headers: { cookie: "auth_token=" + cookie, "content-type": "application/json", ...headers },
    ...(data !== undefined && { body: JSON.stringify(data) }),
  });
}
const rows = () => db.all("SELECT * FROM auditLog ORDER BY id").map(r => ({ ...r, detail: JSON.parse(r.detail) }));
const at = id => ({ params: Promise.resolve({ id }) });
const sso = (name, extra) => token({ role: "admin", oidc: true, oidcEmail: `${name}@example.invalid`, oidcSub: `sub-${name}`,
  authTime: Math.floor(Date.now() / 1000), ...extra });

beforeAll(async () => {
  vi.stubEnv("DATA_DIR", dir); vi.stubEnv("HOME", dir); vi.stubEnv("JWT_SECRET", "audit-fixture-secret");
  vi.stubEnv("INITIAL_PASSWORD", "fixture-admin-credential"); vi.stubEnv("PROXYROUTE_PEER_TOKEN", "fixture-peer");
  repo = await import("@/lib/db/index.js");
  db = await (await import("@/lib/db/driver")).getAdapter();
  ({ createDashboardAuthToken: token } = await import("@/lib/auth/dashboardSession"));
  ({ withAudit } = await import("@/lib/observability/auditRoute.js"));
  ({ sessionActor } = await import("@/lib/observability/audit.js"));
  alice = await sso("alice");
});
beforeEach(() => { db.run("DELETE FROM auditLog"); jar.clear(); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { db?.close(); delete global._dbAdapter; vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

async function withoutAuditStorage(run) {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON auditLog BEGIN SELECT RAISE(FAIL,'fixture'); END");
  try { return await run(); } finally { db.exec("DROP TRIGGER reject_audit"); }
}

describe("identity", () => {
  it("tells SSO administrators apart, including two with the same email", async () => {
    const keys = await load("keys");
    for (const cookie of [alice, await sso("anna"), await sso("alice", { oidcSub: "sub-other" })])
      expect((await keys.POST(req("keys", "POST", { name: "k" }, { cookie }))).status).toBe(201);
    expect(rows().map(r => [r.actor, r.actorId])).toEqual([
      ["oidc:alice@example.invalid", "sub-alice"], ["oidc:anna@example.invalid", "sub-anna"], ["oidc:alice@example.invalid", "sub-other"],
    ]);
  });
  it("uses the subject without a usable email, and never control characters", () => {
    expect(sessionActor({ oidc: true, role: "viewer", oidcSub: "00u1" })).toEqual({ actor: "oidc:00u1", actorId: "00u1", actorRole: "viewer" });
    expect(sessionActor({ saml: true, role: "admin", samlEmail: "a@b.test", samlSubject: JSON.stringify(["issuer", "nameId", "u-7"]) }))
      .toEqual({ actor: "saml:a@b.test", actorId: "u-7", actorRole: "admin" });
    expect(sessionActor({ oidc: true, role: "admin", oidcSub: "x\ny", oidcEmail: "a\u202e b" })).toMatchObject({ actor: "oidc:xy", actorId: "xy" });
  });
  it("records the client behind a trusted proxy next to the TCP peer, and ignores unproven headers", async () => {
    const pools = await load("combos");
    const proxied = { "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "203.0.113.9" };
    await pools.POST(req("combos", "POST", { name: "one" }, { headers: { ...proxied, "x-pr-peer-token": "fixture-peer" } }));
    await pools.POST(req("combos", "POST", { name: "two" }, { headers: proxied }));
    expect(rows().map(r => [r.ip, r.detail.clientIp])).toEqual([["127.0.0.1", "203.0.113.9"], [null, undefined]]);
  });
});

describe("coverage", () => {
  it("records combo changes with the changed fields and name", async () => {
    const combos = await load("combos"), combo = await load("combos/[id]");
    const { id } = await (await combos.POST(req("combos", "POST", { name: "team", models: [] }))).json();
    expect((await combo.PUT(req("combos/x", "PUT", { models: ["openai/gpt"] }), at(id))).status).toBe(200);
    expect((await combo.DELETE(req("combos/x", "DELETE"), at(id))).status).toBe(200);
    expect((await combo.DELETE(req("combos/x", "DELETE"), at("missing"))).status).toBe(404);
    expect(rows().map(r => [r.action, r.target, r.result, r.detail.name, r.detail.fields])).toEqual([
      ["combo.create", id, "success", "team", ["name", "models"]],
      ["combo.update", id, "success", "team", ["models"]],
      ["combo.delete", id, "success", "team", undefined],
      ["combo.delete", "missing", "failure", undefined, undefined],
    ]);
  });
  it("records proxy pool changes without the proxy address or its credentials", async () => {
    const pools = await load("proxy-pools"), pool = await load("proxy-pools/[id]");
    const created = await pools.POST(req("proxy-pools", "POST", { name: "private-pool", proxyUrl: "http://user:private-pass@8.8.8.8:8080" }));
    expect(created.status).toBe(201);
    const { id } = (await created.json()).proxyPool;
    expect((await pool.PUT(req("proxy-pools/x", "PUT", { isActive: false }), at(id))).status).toBe(200);
    expect((await pool.DELETE(req("proxy-pools/x", "DELETE"), at(id))).status).toBe(200);
    expect(rows().map(r => [r.action, r.target, r.result])).toEqual(
      ["create", "update", "delete"].map(a => ["proxy-pool." + a, id, "success"]));
    expect(rows()[1].detail.fields).toEqual(["isActive"]);
    expect(JSON.stringify(rows())).not.toMatch(/private-p|8\.8\.8\.8/);
  });
});

describe("write-ahead entries", () => {
  it("stores the entry before the operation and one final outcome after it", async () => {
    let during;
    const route = withAudit("fixture.run", async () => { during = rows(); return Response.json({}, { status: 202 }); });
    await route(req("x", "POST"));
    expect(during).toEqual([expect.objectContaining({ action: "fixture.run", result: "started", actorId: "sub-alice" })]);
    expect(rows()).toEqual([expect.objectContaining({ id: during[0].id, timestamp: during[0].timestamp, result: "success" })]);
  });
  it("records a thrown handler as a failure and leaves the error alone", async () => {
    await expect(withAudit("fixture.throw", async () => { throw new Error("boom"); })(req("x", "POST"))).rejects.toThrow("boom");
    expect(rows()).toEqual([expect.objectContaining({ action: "fixture.throw", result: "failure" })]);
  });
  it("leaves an unfinished entry if the outcome cannot be stored, and never rewrites a finished one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    db.exec("CREATE TRIGGER reject_outcome BEFORE UPDATE ON auditLog BEGIN SELECT RAISE(FAIL,'fixture'); END");
    try { expect((await withAudit("fixture.lost", async () => Response.json({}))(req("x", "POST"))).status).toBe(200); }
    finally { db.exec("DROP TRIGGER reject_outcome"); }
    const [lost] = rows();
    expect(lost.result).toBe("started");
    await repo.completeAuditEntry(lost.id, { ...lost, result: "success" });
    await repo.completeAuditEntry(lost.id, { ...lost, result: "failure" });
    expect(rows().map(r => r.result)).toEqual(["success", "failure"]);
  });
  it("applies nothing without an entry: combos, provider accounts and sign-in", async () => {
    const combos = await load("combos"), providers = await load("providers"), login = await load("auth/login");
    await withoutAuditStorage(async () => {
      const denied = await combos.POST(req("combos", "POST", { name: "blocked" }));
      expect(denied.status).toBe(503);
      expect((await denied.json()).code).toBe("audit_unavailable");
      const account = await providers.POST(req("providers", "POST", { provider: "openai", name: "blocked", apiKey: "sk-fixture-value" }));
      expect(account.status).toBe(500);
      const headers = { host: "localhost", "x-pr-peer-token": "fixture-peer", "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "127.0.0.1" };
      expect((await login.POST(req("auth/login", "POST", { password: "fixture-admin-credential" }, { cookie: "", headers }))).status).toBe(500);
    });
    expect(jar.has("auth_token")).toBe(false);
    expect(await repo.getComboByName("blocked")).toBeFalsy();
    expect(await repo.getProviderConnections()).toEqual([]);
  });
  it("still signs out when the entry cannot be stored", async () => {
    jar.set("auth_token", await sso("bob"));
    const { getDashboardAuthSession } = await import("@/lib/auth/dashboardSession");
    const copied = jar.get("auth_token");
    const logout = await load("auth/logout");
    await withoutAuditStorage(async () => expect((await logout.POST(req("auth/logout", "POST", undefined, { cookie: copied }))).status).toBe(200));
    expect(await getDashboardAuthSession(copied)).toBeNull();
  });
});

describe("retention and export", () => {
  it("changes audit retention only through its own recorded route", async () => {
    const auditLog = await load("audit-log"), settings = await load("settings");
    expect((await settings.PATCH(req("settings", "PATCH", { auditRetentionDays: 7 }))).status).toBe(200);
    expect((await repo.getAuditRetention()).days).toBe(365);
    for (const retentionDays of [29, 3651, "90", null])
      expect((await auditLog.PATCH(req("audit-log", "PATCH", { retentionDays }))).status).toBe(400);
    expect((await auditLog.PATCH(req("audit-log", "PATCH", { retentionDays: 90 }, { cookie: await token({ role: "viewer" }) }))).status).toBe(403);
    const saved = await auditLog.PATCH(req("audit-log", "PATCH", { retentionDays: 90 }));
    expect(await saved.json()).toEqual({ retention: { days: 90, min: 30, max: 3650 } });
    expect(rows().filter(r => r.action === "audit.retention").map(r => r.result)).toEqual([...Array(5).fill("failure"), "success"]);
  });
  it("filters by actor email or identity provider ID", async () => {
    const auditLog = await load("audit-log"), combos = await load("combos");
    await combos.POST(req("combos", "POST", { name: "by-alice" }));
    await combos.POST(req("combos", "POST", { name: "by-carol" }, { cookie: await sso("carol") }));
    for (const actor of ["Carol@", "sub-carol"]) {
      const { entries } = await (await auditLog.GET(req("audit-log?actor=" + encodeURIComponent(actor), "GET"))).json();
      expect(entries.map(e => e.detail.name)).toEqual(["by-carol"]);
    }
  });
  it("copies completed events to stdout as single JSON lines only when enabled", async () => {
    const combos = await load("combos"), providers = await load("providers");
    const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    const lines = () => write.mock.calls.map(c => String(c[0])).filter(l => l.includes("proxyroute.audit"));
    await combos.POST(req("combos", "POST", { name: "quiet" }));
    expect(lines()).toEqual([]);
    vi.stubEnv("AUDIT_LOG_STDOUT", "true");
    try {
      await combos.POST(req("combos", "POST", { name: "loud" }));
      await providers.POST(req("providers", "POST", { provider: "openai", name: "streamed", apiKey: "sk-fixture-value" }));
    } finally { vi.stubEnv("AUDIT_LOG_STDOUT", ""); }
    const events = lines().map(l => { expect(l).toMatch(/^[^\n]+\n$/); return JSON.parse(l); });
    expect(events.map(e => [e.action, e.result, e.actorId])).toEqual([["combo.create", "success", "sub-alice"], ["provider.create", "success", "sub-alice"]]);
  });
});
