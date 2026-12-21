import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { SignJWT } from "jose";
import { getDashboardSessionPolicy } from "@/lib/auth/dashboardSessionPolicy.js";
import { dashboardCookieTransport } from "@/lib/auth/cookieTransport.js";
import { setupFactor, totp } from "@/lib/auth/adminTotp.js";

const fixture = vi.hoisted(() => ({
  jar: new Map(),
  oidcPayload: vi.fn(),
  samlProfile: vi.fn(),
  cookieStore: {
    get: (name) => fixture.jar.get(name),
    set: (name, value, options) => fixture.jar.set(name, { value, options }),
    delete: (name) => fixture.jar.delete(name),
  },
}));
vi.mock("next/headers", () => ({ cookies: async () => fixture.cookieStore }));
vi.mock("@/lib/auth/oidc", async original => ({
  ...await original(),
  fetchOidcDiscovery: async () => ({ issuer: "https://oidc.example.test", authorization_endpoint: "https://oidc.example.test/authorize" }),
  exchangeOidcCode: async () => ({ id_token: "offline-id-token" }),
  verifyOidcIdToken: fixture.oidcPayload,
}));
vi.mock("@/lib/auth/saml.js", async original => ({
  ...await original(), validateSamlResponse: fixture.samlProfile,
}));

const password = "offline-fixture-password";
const keySecret = "fixture-signing-key-is-not-a-production-secret";
const peer = "trusted-fixture-for-transport";
const origin = "https://router.example.test";
const tick = 1_800_000_000_000;
const setTime = seconds => vi.setSystemTime(tick + seconds * 1000);
const sec = () => Math.floor(Date.now() / 1000);
const endpoint = "/api/keys";
const req = (path, { method = "GET", body, token, proof, headers = {}, url = origin } = {}) =>
  new NextRequest(url + path, {
    method, body: body === undefined ? undefined : JSON.stringify(body),
    headers: { host: new URL(url).host, origin: url, ...headers, ...((token || proof) && {
      cookie: [token && "auth_token=" + token, proof && "pr_dashboard_reauth=" + proof].filter(Boolean).join("; "),
    }) },
  });
const context = id => ({ params: Promise.resolve({ id }) });
const currentToken = () => fixture.jar.get("auth_token")?.value;
const currentProof = () => fixture.jar.get("pr_dashboard_reauth")?.value;
let dir, db, settings, auth, login, activity, logout, rotate, revokeAll, reveal, list, details;
let reauth, oidcStart, oidcCallback, samlStart, samlAcs, guard, keyId;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "proxyroute-session-policy-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("JWT_SECRET", keySecret);
  vi.stubEnv("INITIAL_PASSWORD", password);
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", peer);
  vi.stubEnv("BASE_URL", origin);
  vi.stubEnv("DASHBOARD_SESSION_ABSOLUTE_SECONDS", "120");
  vi.stubEnv("DASHBOARD_SESSION_IDLE_SECONDS", "60");
  vi.stubEnv("DASHBOARD_SESSION_REAUTH_SECONDS", "15");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
  settings = await import("@/lib/localDb");
  auth = await import("@/lib/auth/dashboardSession");
  ({ proxy: guard } = await import("@/dashboardGuard"));
  ({ POST: login } = await import("@/app/api/auth/login/route"));
  ({ POST: logout } = await import("@/app/api/auth/logout/route"));
  ({ POST: activity } = await import("@/app/api/auth/activity/route"));
  ({ POST: revokeAll } = await import("@/app/api/auth/sessions/revoke/route"));
  ({ POST: reauth } = await import("@/app/api/auth/reauth/route"));
  ({ POST: reveal } = await import("@/app/api/keys/[id]/reveal/route"));
  ({ POST: rotate } = await import("@/app/api/keys/[id]/rotate/route"));
  list = await import("@/app/api/keys/route");
  details = await import("@/app/api/keys/[id]/route");
  ({ GET: oidcStart } = await import("@/app/api/auth/oidc/start/route"));
  ({ GET: oidcCallback } = await import("@/app/api/auth/oidc/callback/route"));
  ({ GET: samlStart } = await import("@/app/api/auth/saml/start/route"));
  ({ POST: samlAcs } = await import("@/app/api/auth/saml/acs/route"));
});
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  setTime(0);
  fixture.jar.clear();
  await settings.updateSettings({ requireLogin: true, password: null, adminFactor: null, authMode: "password",
    ssoType: "oidc", oidcIssuerUrl: "https://oidc.example.test", oidcClientId: "client-id",
    oidcClientSecret: "fixture-secret", samlEntryPoint: "https://saml.example.test/login", samlCert: "fixture",
    ssoAdminEmails: ["admin@example.test"] }, { revokeSessions: true });
  ({ id: keyId } = await settings.createApiKey("Session fixture", "machine"));
});
afterEach(() => vi.useRealTimers());
afterAll(() => {
  db?.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

async function signIn(options = {}) {
  return login(req("/api/auth/login", { method: "POST", body: { password }, ...options }));
}
const keyRequest = (action, suffix, token, proof, extra = {}) => action(
  req(endpoint + "/" + keyId + suffix, { method: "POST", token, proof, ...extra }), context(keyId));
const userActivity = token => activity(req("/api/auth/activity", { method: "POST", token }));

it("publishes only effective, bounded policy durations", () => {
  expect(getDashboardSessionPolicy({})).toEqual({ absoluteSeconds: 86400, idleSeconds: 1800, reauthSeconds: 300 });
  expect(getDashboardSessionPolicy({
    DASHBOARD_SESSION_ABSOLUTE_SECONDS: "90", DASHBOARD_SESSION_IDLE_SECONDS: "junk", DASHBOARD_SESSION_REAUTH_SECONDS: "999",
    JWT_SECRET: "never returned",
  })).toEqual({ absoluteSeconds: 90, idleSeconds: 90, reauthSeconds: 90 });
});

it("slides on explicit activity, does not slide on reads, and cannot cross the hard deadline", async () => {
  const token = await auth.createDashboardAuthToken({ role: "viewer" });
  setTime(55);
  expect((await guard(req("/api/notifications", { token }))).headers.get("x-middleware-next")).toBe("1");
  setTime(60);
  expect((await userActivity(token)).status).toBe(401);

  setTime(70);
  const active = await auth.createDashboardAuthToken({ role: "viewer" });
  setTime(120);
  expect((await userActivity(active)).status).toBe(204);
  setTime(175);
  expect((await userActivity(active)).status).toBe(204);
  setTime(189);
  expect(await auth.getDashboardAuthSession(active)).not.toBeNull();
  setTime(190);
  expect((await userActivity(active)).status).toBe(401);
});

it("enforces logout and administrator revocation and requires an active server record", async () => {
  const issued = await auth.createDashboardAuthToken({ role: "admin" });
  const sibling = await auth.createDashboardAuthToken({ role: "admin" });
  fixture.jar.set("auth_token", { value: issued });
  expect((await logout(req("/api/auth/logout", { method: "POST", token: issued }))).ok).toBe(true);
  expect((await userActivity(issued)).status).toBe(401);
  expect(await auth.getDashboardAuthSession(sibling)).not.toBeNull();
  expect((await revokeAll(req("/api/auth/sessions/revoke", { method: "POST", token: sibling }))).ok).toBe(true);
  expect(await auth.getDashboardAuthSession(sibling)).toBeNull();
  const legacy = await new SignJWT({
    authenticated: true, role: "admin", sessionEpoch: (await settings.getSettings()).sessionEpoch,
  }).setProtectedHeader({ alg: "HS256" }).setJti("older-version-session").setIssuedAt(sec()).setExpirationTime(sec() + 120)
    .sign(new TextEncoder().encode(keySecret));
  expect(await auth.getDashboardAuthSession(legacy)).toBeNull();
});

it("scopes Docker host cookies to a stamped gateway, loopback Host and direct connection", () => {
  const check = (extra = {}) => dashboardCookieTransport(new Request("http://localhost:20128", { headers: {
    "x-pr-peer-token": peer, "x-pr-socket-ip": "::ffff:172.17.0.1", host: "localhost:20128", ...extra,
  } }));
  vi.stubEnv("PROXYROUTE_DOCKER_PEER", "172.17.0.1");
  expect(check()).toBeNull();
  vi.stubEnv("PROXYROUTE_DOCKER_LOOPBACK", "1");
  expect(check()).toBe("loopback");
  for (const headers of [{ host: "external.example" }, { "x-pr-via-proxy": "1" },
    { "x-pr-socket-ip": "172.17.0.2" }, { "x-pr-peer-token": "untrusted" }]) {
    expect(check(headers)).toBeNull();
  }
  vi.stubEnv("PROXYROUTE_DOCKER_LOOPBACK", undefined);
  vi.stubEnv("PROXYROUTE_DOCKER_PEER", undefined);
});

it("issues host-only secure remote cookies and allows cleartext only for verified SSH loopback", async () => {
  const transport = (url, headers) => req("/api/auth/login", { method: "POST", url, headers });
  const direct = { "x-pr-real-ip": "::1", "x-pr-socket-ip": "::1", "x-pr-peer-token": peer };
  const forwarded = { "x-pr-peer-token": peer, "x-pr-via-proxy": "1", "x-forwarded-proto": "https" };
  expect(dashboardCookieTransport(transport("http://localhost:20128", direct))).toBe("loopback");
  expect(dashboardCookieTransport(transport("http://router.example.test", { ...direct, ...forwarded }))).toBe("https");
  expect(dashboardCookieTransport(transport("http://router.example.test", forwarded))).toBeNull();
  expect(dashboardCookieTransport(transport("http://router.example.test", {
    ...forwarded, "x-pr-socket-ip": "203.0.113.10",
  }))).toBeNull();
  expect(dashboardCookieTransport(transport("http://localhost:20128", {
    ...direct, "x-pr-via-proxy": "1",
  }))).toBeNull();
  expect((await signIn({ url: "http://router.example.test", headers: { "x-forwarded-proto": "https" } })).status).toBe(403);
  expect(fixture.jar.has("auth_token")).toBe(false);
  expect((await signIn()).ok).toBe(true);
  const remote = fixture.jar.get("auth_token").options;
  expect(remote).toEqual({ httpOnly: true, secure: true, sameSite: "lax", path: "/", maxAge: 120 });
  expect((await signIn({ url: "http://localhost:20128", headers: direct })).ok).toBe(true);
  expect(fixture.jar.get("auth_token").options).toEqual({ ...remote, secure: false });
});

it("checks step-up before revealing, rotating, creating or deleting a key and strips secrets from metadata", async () => {
  const token = await auth.createDashboardAuthToken({ role: "admin" });
  const viewer = await auth.createDashboardAuthToken({ role: "viewer" });
  const original = await settings.getApiKeyById(keyId);
  setTime(15);
  const listing = await list.GET(req(endpoint, { token }));
  const item = await details.GET(req(endpoint + "/" + keyId, { token }), context(keyId));
  const updated = await details.PUT(req(endpoint + "/" + keyId, { method: "PUT", token, body: { name: "New name" } }), context(keyId));
  for (const res of [listing, item, updated]) {
    expect(res.ok).toBe(true);
    expect(await res.text()).not.toContain(original.key);
  }
  const replies = [
    await keyRequest(reveal, "/reveal", token),
    await keyRequest(rotate, "/rotate", token, null, { body: { keyVersion: 1 } }),
    await list.POST(req(endpoint, { method: "POST", token, body: { name: "Blocked" } })),
    await details.DELETE(req(endpoint + "/" + keyId, { method: "DELETE", token }), context(keyId)),
  ];
  for (const res of replies) {
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "reauth_required", method: "password" });
  }
  expect(await settings.getApiKeyById(keyId)).toMatchObject({ key: original.key, keyVersion: 1 });
  expect((await keyRequest(reveal, "/reveal", viewer)).status).toBe(403);
  await settings.updateSettings({ requireLogin: false });
  expect((await keyRequest(reveal, "/reveal")).status).toBe(401);
  const { getConsistentMachineId } = await import("@/shared/utils/machineId");
  const headers = { "x-pr-cli-token": await getConsistentMachineId("pr-cli-auth") };
  expect(await (await keyRequest(reveal, "/reveal", null, null, { headers })).json()).toMatchObject({ key: original.key });
});

it("requires configured MFA for password reauthentication and binds the proof to one session", async () => {
  const { pending } = setupFactor();
  const { expires: _expires, ...factor } = pending;
  await settings.updateSettings({ adminFactor: factor });
  const startCode = totp(factor.secret, Math.floor(sec() / 30));
  expect((await signIn({ body: { password, code: startCode } })).ok).toBe(true);
  const token = currentToken();
  const sibling = await auth.createDashboardAuthToken({ role: "admin" });
  expect((await keyRequest(reveal, "/reveal", token)).ok).toBe(true);
  setTime(30);
  const verify = body => reauth(req("/api/auth/reauth", { method: "POST", body, token }));
  const missingFactor = await verify({ password });
  expect(await missingFactor.json()).toMatchObject({ requiresFactor: true });
  expect((await verify({ password, code: startCode })).status).toBe(401);
  const code = totp(factor.secret, Math.floor(sec() / 30));
  expect((await verify({ password, code })).ok).toBe(true);
  const proof = currentProof();
  expect(fixture.jar.get("pr_dashboard_reauth").options).toMatchObject({ secure: true, httpOnly: true, maxAge: 15 });
  expect((await keyRequest(reveal, "/reveal", token)).status).toBe(403);
  expect((await keyRequest(reveal, "/reveal", sibling, proof)).status).toBe(403);
  const allowed = await keyRequest(reveal, "/reveal", token, proof);
  expect(allowed.ok).toBe(true);
  expect(allowed.headers.get("cache-control")).toBe("no-store");
  setTime(45);
  expect((await keyRequest(reveal, "/reveal", token, proof)).status).toBe(403);
});

it("requests fresh OIDC authentication and rejects missing auth_time or a different account", async () => {
  await settings.updateSettings({ authMode: "oidc" });
  const token = await auth.createDashboardAuthToken({ role: "admin", oidc: true, oidcSub: "idp-admin" });
  fixture.jar.set("auth_token", { value: token });
  setTime(20);
  const tryOidc = async (payload, result) => {
    const start = await oidcStart(req("/api/auth/oidc/start?reauth=1", { token }));
    const parameters = new URL(start.headers.get("location")).searchParams;
    expect(parameters.get("prompt")).toBe("login");
    expect(parameters.get("max_age")).toBe("0");
    fixture.oidcPayload.mockResolvedValueOnce({ email: "admin@example.test", email_verified: true, ...payload });
    const done = await oidcCallback(req(`/api/auth/oidc/callback?state=${parameters.get("state")}&code=fixture`, { token }));
    expect(done.headers.get("location")).toContain("status=" + result);
  };
  await tryOidc({ sub: "idp-admin" }, "failed");
  await tryOidc({ sub: "another-admin", auth_time: sec() }, "failed");
  await tryOidc({ sub: "idp-admin", auth_time: sec() - 20 }, "failed");
  await tryOidc({ sub: "idp-admin", auth_time: sec() }, "verified");
  expect(currentToken()).toBe(token);
  expect((await keyRequest(reveal, "/reveal", token, currentProof())).ok).toBe(true);
});

it("forces SAML reauthentication and binds a cross-site ACS response to the existing session", async () => {
  await settings.updateSettings({ authMode: "saml", ssoType: "saml" });
  const profile = {
    email: "admin@example.test",
    getAssertion: () => ({ Assertion: {
      Issuer: [{ _: "https://saml.example.test" }],
      Subject: [{ NameID: [{ _: "fixture-admin", $: {} }] }],
      AuthnStatement: [{ $: { AuthnInstant: new Date().toISOString() } }],
    } }),
  };
  const { samlAuthentication } = await import("@/lib/auth/saml.js");
  const subject = samlAuthentication(profile, await settings.getSettings()).subject;
  const token = await auth.createDashboardAuthToken({ role: "admin", saml: true, samlSubject: subject });
  fixture.jar.set("auth_token", { value: token });
  setTime(20);
  const start = await samlStart(req("/api/auth/saml/start?reauth=1", { token }));
  const encoded = new URL(start.headers.get("location")).searchParams.get("SAMLRequest");
  const { inflateRawSync } = await import("node:zlib");
  expect(inflateRawSync(Buffer.from(encoded, "base64")).toString()).toContain('ForceAuthn="true"');
  expect(fixture.jar.get("saml_state").options).toMatchObject({ secure: true, sameSite: "none", path: "/api/auth/saml/acs" });
  fixture.jar.delete("auth_token"); // Lax dashboard cookie is absent on the IdP's POST.
  fixture.samlProfile.mockResolvedValueOnce(profile);
  const body = new FormData();
  body.set("SAMLResponse", "offline-signed-assertion-fixture");
  const done = await samlAcs(new NextRequest(origin + "/api/auth/saml/acs", { method: "POST", body }));
  expect(done.headers.get("location")).toContain("status=verified");
  expect((await keyRequest(reveal, "/reveal", token, currentProof())).ok).toBe(true);
  expect((await keyRequest(reveal, "/reveal", token)).status).toBe(403);
});
