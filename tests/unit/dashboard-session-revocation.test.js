import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";

const jar = vi.hoisted(() => new Map());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: name => (jar.has(name) ? { value: jar.get(name) } : undefined), set: (name, value) => jar.set(name, value), delete: name => jar.delete(name) }),
}));

const scratch = mkdtempSync(join(tmpdir(), "proxyroute-session-revoke-"));
let originalEnv, session, logout, db;

beforeAll(async () => {
  originalEnv = ["DATA_DIR", "JWT_SECRET"].map(name => [name, process.env[name]]);
  process.env.DATA_DIR = join(scratch, "data");
  process.env.JWT_SECRET = "session-revocation-test-secret";
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  session = await import("@/lib/auth/dashboardSession");
  ({ POST: logout } = await import("@/app/api/auth/logout/route"));
});

afterAll(() => {
  db?.close();
  rmSync(scratch, { recursive: true, force: true });
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("dashboard session revocation", () => {
  it("gives every session its own id", async () => {
    const a = await session.getDashboardAuthSession(await session.createDashboardAuthToken({ role: "viewer" }));
    const b = await session.getDashboardAuthSession(await session.createDashboardAuthToken({ role: "viewer" }));
    expect(a.jti).toEqual(expect.any(String));
    expect(a.jti).not.toBe(b.jti);
  });

  it("logout revokes the copied cookie but leaves other sessions valid", async () => {
    const token = await session.createDashboardAuthToken({ role: "viewer" });
    const other = await session.createDashboardAuthToken({ role: "viewer" });
    jar.set("auth_token", token);
    const res = await logout(new NextRequest("http://localhost/api/auth/logout", { method: "POST" }));
    expect(res.status).toBe(200);
    expect(jar.has("auth_token")).toBe(false);
    expect(await session.getDashboardAuthSession(token)).toBeNull();
    expect(await session.getDashboardAuthSession(other)).not.toBeNull();
  });

  it("logout without a valid cookie still succeeds", async () => {
    jar.set("auth_token", "not-a-jwt");
    const res = await logout(new NextRequest("http://localhost/api/auth/logout", { method: "POST" }));
    expect(res.status).toBe(200);
  });

  it("drops revocations once the token itself has expired", async () => {
    const { revokeDashboardSessionId, isDashboardSessionRevoked } = await import("@/lib/db/repos/revokedSessionsRepo.js");
    await revokeDashboardSessionId("expired-jti", Math.floor(Date.now() / 1000) - 10);
    await revokeDashboardSessionId("live-jti", Math.floor(Date.now() / 1000) + 3600);
    expect(await isDashboardSessionRevoked("expired-jti")).toBe(false);
    expect(await isDashboardSessionRevoked("live-jti")).toBe(true);
    expect(db.get("SELECT COUNT(*) AS n FROM revokedSessions WHERE jti = ?", ["expired-jti"]).n).toBe(0);
  });
});

describe("legacy dashboard sessions", () => {
  it("rejects tokens without a session id, since logout could not revoke them", async () => {
    const { SignJWT } = await import("jose");
    const { getSettings } = await import("@/lib/localDb");
    const token = await new SignJWT({ role: "viewer", authenticated: true, sessionEpoch: (await getSettings()).sessionEpoch })
      .setProtectedHeader({ alg: "HS256" }).setExpirationTime("24h")
      .sign(new TextEncoder().encode(process.env.JWT_SECRET));
    expect(await session.getDashboardAuthSession(token)).toBeNull();
  });
});
