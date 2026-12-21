import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import bcrypt from "bcryptjs";
import { NextRequest } from "next/server";
import startupConfig from "../../startup-config.cjs";

const { validateDashboardStartup } = startupConfig;

const jar = vi.hoisted(() => new Map());
vi.mock("next/headers", () => ({
  cookies: async () => ({ get: name => ({ value: jar.get(name) }), set: (name, value) => jar.set(name, value), delete: name => jar.delete(name) }),
}));

const scratch = mkdtempSync(join(tmpdir(), "proxyroute-password-"));
const data = join(scratch, "data");
const initialFile = join(data, "initial-password");
let db, repo, login, logout, change, reset, guard, session;
let originalEnv;
const peer = "setup-test-peer";
const origin = "http://localhost";

const request = (path, { method = "GET", body, ip = "127.0.0.1", token, proxied = false, proof = peer } = {}) =>
  new NextRequest(origin + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: {
      host: "localhost",
      origin,
      "x-pr-real-ip": ip, "x-pr-peer-token": proof, "x-forwarded-for": "127.0.0.1",
      ...(proxied && { "x-pr-via-proxy": "1" }),
      // Remote sign-in is served through an HTTPS-terminating trusted proxy.
      ...(ip !== "127.0.0.1" && {
        "x-pr-via-proxy": "1", "x-pr-socket-ip": "127.0.0.1", "x-forwarded-proto": "https",
      }),
      ...(token && { cookie: "auth_token=" + token }),
    },
  });
const signIn = (opts = {}) => login(request("/api/auth/login", {
  method: "POST", body: { password: "123456" }, ...opts,
}));

beforeAll(async () => {
  originalEnv = ["DATA_DIR", "PROXYROUTE_PEER_TOKEN", "JWT_SECRET"].map(name => [name, process.env[name]]);
  process.env.DATA_DIR = data;
  process.env.PROXYROUTE_PEER_TOKEN = peer;
  process.env.JWT_SECRET = "setup-test-secret";
  repo = await import("@/lib/localDb");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  session = await import("@/lib/auth/dashboardSession");
  ({ proxy: guard } = await import("@/dashboardGuard"));
  ({ POST: login } = await import("@/app/api/auth/login/route"));
  ({ POST: logout } = await import("@/app/api/auth/logout/route"));
  ({ POST: change } = await import("@/app/api/auth/change-password/route"));
  ({ POST: reset } = await import("@/app/api/auth/reset-password/route"));
});
afterAll(() => {
  db?.close();
  rmSync(scratch, { recursive: true, force: true });
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});
beforeEach(async () => {
  vi.stubEnv("INITIAL_PASSWORD", undefined);
  jar.clear();
  rmSync(initialFile, { force: true });
  await repo.updateSettings({ requireLogin: true, password: null });
});
afterEach(() => vi.unstubAllEnvs());

describe("default password policy", () => {
  it.each([
    { source: "explicit default", initial: "123456", password: "123456" },
    { source: "legacy example", initial: "change-me", password: "change-me" },
  ])("restricts password login for the $source", async ({ initial, password }) => {
    vi.stubEnv("INITIAL_PASSWORD", initial);
    const body = { password };
    const response = await signIn({ ip: "198.51.100.2", proxied: true, body });
    expect(response.status).toBe(403);
    expect((await response.json()).error).toMatch(/initial password must be changed/);
    expect(jar.has("auth_token")).toBe(false);
    expect(await (await signIn({ body })).json()).toMatchObject({ success: true, mustChangePassword: true });
  });

  it.each(["123456", "change-me"])("rejects the known password %s even when a legacy hash is stored", async password => {
    await repo.updateSettings({ password: await bcrypt.hash(password, 4) });
    const response = await signIn({ body: { password } });
    expect(response.status).toBe(401);
    expect(jar.has("auth_token")).toBe(false);
  });

  it("creates one hash and private file across concurrent initial logins", async () => {
    const responses = await Promise.all([signIn(), signIn({ body: { password: "change-me" } })]);
    expect(responses.map(response => response.status)).toEqual([401, 401]);
    const initial = readFileSync(initialFile, "utf8").trim();
    const settings = await repo.getSettings();
    expect(await bcrypt.compare(initial, settings.password)).toBe(true);
    expect(JSON.stringify(settings)).not.toContain(initial);
    if (process.platform !== "win32") expect(statSync(initialFile).mode & 0o777).toBe(0o600);
    expect(await (await signIn({ body: { password: initial } })).json()).toMatchObject({ success: true, mustChangePassword: true });
  });

  it.skipIf(process.platform === "win32")("reset replaces a symlink, keeps the password off the wire, and overrides INITIAL_PASSWORD", async () => {
    vi.stubEnv("INITIAL_PASSWORD", "123456");
    const target = join(scratch, "unrelated-file");
    writeFileSync(target, "unchanged");
    symlinkSync(target, initialFile);
    const response = await reset(request("/api/auth/reset-password", { method: "POST" }));
    const initial = readFileSync(initialFile, "utf8").trim();
    expect(initial.length).toBeGreaterThan(20);
    expect(readFileSync(target, "utf8")).toBe("unchanged");
    expect(await response.json()).toEqual({ success: true, file: "initial-password" });
    expect((await signIn()).status).toBe(401);
    expect((await signIn({ body: { password: initial } })).status).toBe(200);
  });

  it("rejects a forged loopback IP or an unresolved proxy chain", async () => {
    expect((await signIn({ proof: "forged" })).status).toBe(403);
    expect((await signIn({ ip: "", proxied: true })).status).toBe(403);
  });

  it("limits a loopback session to setup, invalidates it on change, and allows remote access with the new password", async () => {
    const { ensureInitialPassword } = await import("@/lib/auth/dashboardPassword");
    await ensureInitialPassword();
    const password = readFileSync(initialFile, "utf8").trim();
    expect((await (await signIn({ body: { password } })).json()).mustChangePassword).toBe(true);
    const token = jar.get("auth_token");
    expect(await session.verifyDashboardAuthToken(token)).toBe(false);
    expect((await guard(request("/dashboard", { token }))).headers.get("location")).toMatch(/\/dashboard\/profile\/password$/);
    expect((await guard(request("/dashboard/profile/password", { token }))).status).toBe(200);
    expect((await guard(request("/api/auth/logout", { token, method: "POST" }))).status).toBe(200);
    for (const path of ["/api/settings", "/api/auth/status", "/api/keys"]) {
      expect((await guard(request(path, { token }))).status).toBe(403);
      if (path === "/api/settings") expect((await guard(request(path, { token, method: "PATCH" }))).status).toBe(403);
    }

    const setup = (body, ip) => request("/api/auth/change-password", { method: "POST", token, body, ip });
    expect((await guard(setup({ newPassword: "replacement-password" }, "203.0.113.1"))).status).toBe(403);
    expect((await change(setup({ newPassword: "replacement-password" }, "203.0.113.1"))).status).toBe(403);
    expect((await change(setup({ newPassword: "123456" }))).status).toBe(400);
    expect((await change(setup({ newPassword: "change-me" }))).status).toBe(400);
    expect((await change(setup({ newPassword: "replacement-password", requireLogin: false }))).status).toBe(400);
    expect((await guard(setup({ newPassword: "replacement-password" }))).status).toBe(200);
    expect((await change(setup({ newPassword: "replacement-password" }))).status).toBe(204);
    expect(existsSync(initialFile)).toBe(false);
    expect((await repo.getSettings()).generatedPasswordPending).toBeUndefined();
    expect(await session.getDashboardAuthSession(token)).toBeNull();
    expect((await guard(request("/api/settings", { token: jar.get("auth_token") }))).status).toBe(200);
    const remote = await signIn({ ip: "198.51.100.2", body: { password: "replacement-password" } });
    expect(await remote.json()).toMatchObject({ success: true, mustChangePassword: false });
  });

  it("allows logout from the restricted session", async () => {
    vi.stubEnv("INITIAL_PASSWORD", "123456");
    await signIn();
    expect((await logout(request("/api/auth/logout", { method: "POST" }))).status).toBe(200);
    expect(jar.has("auth_token")).toBe(false);
  });

  it("rejects an unrestricted cookie issued before upgrading while the password is still default", async () => {
    const token = await session.createDashboardAuthToken({ role: "admin" });
    expect((await guard(request("/api/settings", { token, ip: "198.51.100.3" }))).status).toBe(401);
  });

  it("allows remote login when a unique INITIAL_PASSWORD is set", async () => {
    vi.stubEnv("INITIAL_PASSWORD", "custom-initial-password");
    const response = await signIn({ ip: "198.51.100.4", body: { password: "custom-initial-password" } });
    expect(await response.json()).toMatchObject({ success: true, mustChangePassword: false });
  });
});

it.each([undefined, "", "change-me-to-a-long-random-secret"])("requires a configured JWT secret on public binds (%s)", secret => {
  for (const host of [undefined, "0.0.0.0", "::", "192.0.2.4", "router.example.test"]) {
    expect(() => validateDashboardStartup(host, secret)).toThrow(/JWT_SECRET.*non-loopback/);
  }
  for (const host of ["localhost", "127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    expect(() => validateDashboardStartup(host, secret)).not.toThrow();
  }
  expect(() => validateDashboardStartup("0.0.0.0", "a-unique-test-secret")).not.toThrow();
});

it("refuses a non-loopback startup before opening its HTTP listener", () => {
  const dir = mkdtempSync(join(scratch, "standalone-"));
  for (const file of ["custom-server.js", "startup-config.cjs", "trusted-proxies.cjs", "public-ingress.cjs"]) {
    copyFileSync(new URL(`../../${file}`, import.meta.url), join(dir, file));
  }
  writeFileSync(join(dir, "server.js"), `
    const server = require("http").createServer((_, res) => res.end("ok"));
    server.listen(0, process.env.HOSTNAME, () => { console.log("listening"); server.close(); });
  `);
  const result = spawnSync(process.execPath, [join(dir, "custom-server.js")], {
    cwd: dir, encoding: "utf8", env: { HOSTNAME: "0.0.0.0" }, timeout: 3000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Fatal configuration error: JWT_SECRET/);
  expect(result.stdout).not.toContain("listening");
});

it.skipIf(process.platform === "win32")("creates and tightens private data directories and files", async () => {
  const file = join(data, "db", "data.sqlite");
  const kek = join(data, "key-encryption-key");
  expect(statSync(data).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(statSync(kek).mode & 0o777).toBe(0o600);
  chmodSync(data, 0o755);
  chmodSync(file, 0o644);
  const { ensureDirs } = await import("@/lib/db/paths");
  ensureDirs();
  expect(statSync(data).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
});
