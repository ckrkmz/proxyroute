import { afterEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, symlink, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recoveryEvidence } from "@/lib/observability/recoveryEvidence";
import { securityOverview } from "@/lib/observability/securityOverview";
import { evaluate } from "@/lib/notifications/rules";

const dirs = [];
async function createDir() {
  const dir = await mkdtemp(join(tmpdir(), "pr-overview-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(d => rm(d, { recursive: true, force: true })));
});

it("does not infer recovery from a backup and ignores malformed, oversized and linked evidence", async () => {
  const dir = await createDir();
  vi.stubEnv("PROXYROUTE_BACKUP_MAX_HOURS", "24");
  const file = join(dir, "backup-status.json");
  await writeFile(file, JSON.stringify({ status: "ok", details: "never-return" }));
  const then = new Date(Date.now() - 25 * 3600000);
  await utimes(file, then, then);
  await symlink(file, join(dir, "backup-verification.json"));
  const drill = join(dir, "recovery-drill.json");
  await writeFile(drill, " ".repeat(600) + '{"status":"ok"}');
  const result = await recoveryEvidence(dir);
  expect(result).toMatchObject({ backup: { status: "ok" }, verification: null, drill: null, overdue: true });
  expect(JSON.stringify(result)).not.toContain("never-return");
  await writeFile(drill, "not-json");
  expect((await recoveryEvidence(dir)).drill).toBeNull();
});

it("does not return settings, key fingerprints, paths, OAuth credentials or arbitrary role claims", async () => {
  const directory = await createDir();
  const db = { get: sql => sql.includes("providerKek") ? { value: "3:private-reference:vault" }
    : sql.includes("auditLog") ? { failures: 2, transfers: 0, rotations: 1 } : { n: 0 } };
  const report = await securityOverview({ directory, db, transport: "https",
    settings: { requireLogin: true, requireApiKey: true, adminFactor: { secret: "private-factor" },
      oidcClientSecret: "private-client", tenant: "private-tenant" },
    env: { JWT_SECRET: "private-jwt", PROXYROUTE_PROVIDER_KEY_DIR: directory, ALLOW_PRIVATE_PROVIDER_URLS: "true" } });
  expect(report.providerVersion).toBe(3);
  expect(report.providerMode).toBe("Vault");
  expect(report.checks).toContainEqual(expect.objectContaining({ name: "Private destinations", state: "review" }));
  expect(JSON.stringify(report)).not.toMatch(/private-|pr-overview-/);
});

it("flags disabled public limits and active keys without a quota or budget", async () => {
  const directory = await createDir();
  const { default: ingress } = await import("../../public-ingress.cjs");
  const state = async (publicPolicy, unlimited, env = {}) => {
    const db = { get: sql => sql.includes("apiKeys") ? { total: 2, complete: 2, active: 2, unlimited } : { failures: 0 } };
    const { checks } = await securityOverview({ directory, db, transport: "https", settings: { publicPolicy },
      env: { PROXYROUTE_PUBLIC_HOST: "api.example.com", ...env } });
    return ["Public API limits", "Gateway key quotas"].map(name => checks.find(c => c.name === name).state);
  };
  expect(await state(ingress.defaults, 0)).toEqual(["ok", "ok"]);
  expect(await state(ingress.unlimited, 1)).toEqual(["review", "review"]);
  expect(await state({ ...ingress.defaults, slots: 0 }, 0)).toEqual(["review", "ok"]);
  expect(await state(ingress.defaults, 0, { PROXYROUTE_PUBLIC_TIMEOUT_SECONDS: "0" })).toEqual(["review", "ok"]);
  expect(await state(ingress.unlimited, 0, { PROXYROUTE_PUBLIC_HOST: "" })).toEqual(["unknown", "ok"]);
});

it("emits security and recovery events without exposing raw detail", () => {
  const events = evaluate({ keys: [], providers: [], requests: 0,
    recovery: { overdue: true, verification: { status: "failed" }, drill: { status: "failed" } },
    security: { imports: 1, exports: 1, rotations: 1, debug: 1 } }, Date.now());
  expect(events.map(e => e.type).sort()).toEqual(["backup.drill","backup.overdue","backup.verification",
    "security.capture","security.export","security.import","security.rotate"]);
  expect(events.every(e => e.severity && !e.label)).toBe(true);
});

const mocks = vi.hoisted(() => ({ session: vi.fn(), guard: vi.fn(), adapter: vi.fn(), fresh: vi.fn(), save: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: mocks.session, hasFreshDashboardAuth: mocks.fresh,
}));
vi.mock("@/dashboardGuard", () => ({ requireDashboardAdmin: mocks.guard }));
vi.mock("@/lib/db/driver", () => ({ getAdapter: mocks.adapter }));
vi.mock("@/lib/db/repos/settingsRepo", () => ({ getSettings: async () => ({}), updateSettings: mocks.save }));
vi.mock("@/lib/observability/audit", () => ({ sessionActor: () => ({}), audit: vi.fn() }));
vi.mock("@/lib/db/paths", () => ({ DATA_DIR: "unused" }));
it.each([[null,401],[{role:"viewer"},403],[{role:"admin",mustChangePassword:true},403]])
  ("requires a full administrator session: %j", async (session, expected) => {
    const { GET } = await import("@/app/api/settings/security/overview/route");
    mocks.session.mockResolvedValue(session);
    const response = await GET({ cookies: new Map() });
    expect(response.status).toBe(expected);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.adapter).not.toHaveBeenCalled();
  });

it("requires recent verification before applying a public exposure change", async () => {
  const { POST } = await import("@/app/api/settings/security/route");
  const ingress = (await import("../../public-ingress.cjs")).default;
  mocks.session.mockResolvedValue({ role: "admin", sessionEpoch: 5, oidc: true });
  mocks.fresh.mockResolvedValue(false);
  const request = new Request("https://localhost/api/settings/security", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "policy", policy: { ...ingress.defaults, enabled: false } }),
  });
  request.cookies = new Map();
  const response = await POST(request);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "reauth_required", method: "oidc" });
  expect(mocks.save).not.toHaveBeenCalled();
});
