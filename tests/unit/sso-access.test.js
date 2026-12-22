import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeDomainList, normalizeEmailList, ssoRole } from "@/lib/auth/dashboardRoles.js";
import { mergeWithDefaults } from "@/lib/db/repos/settingsRepo.js";

const mocks = vi.hoisted(() => ({ cookies: vi.fn(), idToken: vi.fn(), samlProfile: vi.fn() }));
vi.mock("next/headers", () => ({ cookies: mocks.cookies }));
vi.mock("@/lib/auth/oidc", async original => ({
  ...await original(), fetchOidcDiscovery: async () => ({ issuer: "https://idp.test" }),
  exchangeOidcCode: async () => ({ id_token: "fixture" }), verifyOidcIdToken: mocks.idToken,
}));
vi.mock("@/lib/auth/saml.js", async original => ({ ...await original(), validateSamlResponse: mocks.samlProfile }));

const oidc = { ssoType: "oidc", oidcIssuerUrl: "https://idp.test", oidcClientId: "client", oidcClientSecret: "secret" };
const saml = { ssoType: "saml", samlEntryPoint: "https://idp.test/saml", samlCert: "fixture" };

describe("ssoRole", () => {
  const rules = {
    ssoAccess: "restricted", ssoAdminEmails: ["boss@example.org"], ssoAdminGroups: ["Operators"],
    ssoAllowedEmails: ["guest@partner.test"], ssoAllowedDomains: ["example.org"], ssoAllowedGroups: ["Staff"],
  };
  it.each([
    ["boss@example.org", undefined, "admin"], [null, ["Operators"], "admin"],
    [" Guest@Partner.test ", undefined, "viewer"], ["dev@EXAMPLE.org", undefined, "viewer"],
    [null, "Staff", "viewer"], [null, ["staff"], null],
    ["other@partner.test", undefined, null], ["dev@eu.example.org", undefined, null],
    ["dev@notexample.org", undefined, null], ["dev@example.org.evil.test", undefined, null],
    ["dev@evil.test@example.org", undefined, null], ["example.org", undefined, null],
    [null, undefined, null], ["", [""], null], [{ email: "boss@example.org" }, { 0: "Staff" }, null],
  ])("maps %j with groups %j to %s", (email, groups, role) => {
    expect(ssoRole(rules, email, groups)).toBe(role);
  });

  it("admits nobody without rules and only opens for the exact setting", () => {
    expect(ssoRole({}, "dev@example.org", ["Staff"])).toBeNull();
    expect(ssoRole({ ssoAccess: true }, "dev@example.org")).toBeNull();
    expect(ssoRole({ ssoAccess: "anyone" }, null)).toBe("viewer");
  });
});

it("normalizes domains and rejects entries that could never match", () => {
  expect(normalizeDomainList([" @Example.org ", "example.org", "corp"])).toEqual(["example.org", "corp"]);
  for (const bad of ["*.example.org", "a@example.org", "example.org.", "https://example.org"]) expect(normalizeDomainList([bad])).toBeNull();
  expect(normalizeEmailList([" Dev@Example.org "])).toEqual(["dev@example.org"]);
  expect(normalizeEmailList(["example.org"])).toBeNull();
});

it.each([
  [{}, "restricted"], [null, "restricted"],
  [{ ...oidc, authMode: "sso" }, "anyone"], [{ ...oidc, authMode: "both" }, "anyone"],
  [{ ...saml, authMode: "both" }, "anyone"], [{ ...saml, ssoType: undefined, authMode: "saml" }, "anyone"],
  [{ ...oidc, authMode: "password" }, "restricted"], [{ ...oidc, oidcClientSecret: "", authMode: "both" }, "restricted"],
  [{ ...oidc, authMode: "both", ssoAccess: "restricted" }, "restricted"], [{ ...oidc, authMode: "both", ssoAccess: "other" }, "restricted"],
])("derives access for stored settings %j as %s", (raw, access) => {
  expect(mergeWithDefaults(raw).ssoAccess).toBe(access);
});

describe("stored policy and sign-in", () => {
  const dir = mkdtempSync(join(tmpdir(), "sso-access-"));
  let repo, driver, session, jar, encodeConfig;
  const store = data => driver.run("INSERT INTO settings(id, data) VALUES(1, ?) ON CONFLICT(id) DO UPDATE SET data = excluded.data",
    [encodeConfig(driver, "settings", 1, data)]);
  const patch = async body => {
    const { PATCH } = await import("@/app/api/settings/route");
    return PATCH(new NextRequest("http://localhost/api/settings", { method: "PATCH", body: JSON.stringify(body) }));
  };
  async function signIn(claims, state = "fixture") {
    for (const name of ["oidc_state", "oidc_nonce", "oidc_code_verifier"]) jar.set(name, state);
    mocks.idToken.mockResolvedValue({ sub: "subject", ...claims });
    const { GET } = await import("@/app/api/auth/oidc/callback/route");
    const response = await GET(new NextRequest(`http://localhost/api/auth/oidc/callback?state=${state}&code=code`, {
      headers: { host: "localhost", "x-pr-peer-token": "sso-peer", "x-pr-socket-ip": "127.0.0.1", "x-pr-real-ip": "127.0.0.1" },
    }));
    return response.headers.get("location");
  }

  beforeAll(async () => {
    for (const [key, value] of Object.entries({ DATA_DIR: dir, HOME: dir, JWT_SECRET: "sso-access-fixture-secret",
      BASE_URL: "http://localhost", PROXYROUTE_PEER_TOKEN: "sso-peer" })) vi.stubEnv(key, value);
    vi.resetModules();
    repo = await import("@/lib/db/index.js");
    driver = await (await import("@/lib/db/driver.js")).getAdapter();
    ({ encodeConfig } = await import("@/lib/db/helpers/providerEncryption.js"));
    session = await import("@/lib/auth/dashboardSession");
  });
  beforeEach(() => {
    driver.run("DELETE FROM settings");
    jar = new Map();
    mocks.cookies.mockResolvedValue({ get: k => jar.has(k) ? { value: jar.get(k) } : undefined,
      set: (k, v) => jar.set(k, v), delete: k => jar.delete(k) });
  });
  afterAll(() => {
    driver?.close(); delete global._dbAdapter; vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it("starts restricted when SSO is first configured, and refuses unlisted users without a session", async () => {
    expect((await patch({ ...oidc, authMode: "both", ssoAdminEmails: ["boss@example.org"] })).status).toBe(200);
    expect((await repo.getSettings()).ssoAccess).toBe("restricted");
    expect(await signIn({ email: "dev@example.org", email_verified: true })).toMatch(/\/login\?error=sso_access_denied$/);
    expect(jar.has("auth_token")).toBe(false);
    expect(driver.get("SELECT result FROM auditLog WHERE action='login' ORDER BY id DESC LIMIT 1").result).toBe("failure");

    expect((await patch({ ssoAllowedDomains: ["@Example.org"] })).status).toBe(200);
    expect(await signIn({ email: "dev@example.org", email_verified: false })).toMatch(/sso_access_denied$/);
    expect(await signIn({ email: "dev@example.org", email_verified: true })).toMatch(/\/dashboard$/);
    expect(await session.getDashboardAuthSession(jar.get("auth_token"))).toMatchObject({ role: "viewer" });
    expect(await signIn({ email: "boss@example.org", email_verified: true })).toMatch(/\/dashboard$/);
    expect(await session.getDashboardAuthSession(jar.get("auth_token"))).toMatchObject({ role: "admin" });
  });

  it("refuses unlisted SAML users without counting towards the sign-in lockout", async () => {
    await patch({ ...saml, authMode: "both", ssoAllowedGroups: ["Staff"] });
    const { POST } = await import("@/app/api/auth/saml/acs/route");
    const send = async profile => {
      jar.set("saml_state", "request-id");
      mocks.samlProfile.mockResolvedValue(profile);
      const body = new FormData(); body.set("SAMLResponse", "fixture");
      return (await POST(new NextRequest("https://localhost/api/auth/saml/acs", { method: "POST", body }))).headers.get("location");
    };
    for (let i = 0; i < 12; i++) expect(await send({ nameID: "dev@example.org" })).toMatch(/sso_access_denied$/);
    expect(jar.has("auth_token")).toBe(false);
    expect(await send({ groups: ["Staff"] })).toMatch(/\/dashboard$/);
  });

  it("keeps existing SSO users and sessions on upgrade until access is restricted", async () => {
    store({ ...oidc, authMode: "sso", sessionEpoch: 3, ssoAdminEmails: ["boss@example.org"] });
    expect(await signIn({ email: "dev@example.org", email_verified: true })).toMatch(/\/dashboard$/);
    // An unrelated save records the decision without signing anyone out.
    await repo.updateSettings({ rtkEnabled: false });
    expect(await repo.getSettings()).toMatchObject({ ssoAccess: "anyone", sessionEpoch: 3 });
    // Switching SSO off and on again does not change it either.
    await repo.updateSettings({ authMode: "password" });
    expect((await repo.updateSettings({ authMode: "sso" })).ssoAccess).toBe("anyone");

    const token = jar.get("auth_token");
    const { sessionEpoch } = await repo.getSettings();
    expect((await patch({ ssoAccess: "restricted" })).status).toBe(200);
    expect((await repo.getSettings()).sessionEpoch).toBe(sessionEpoch + 1);
    expect(await session.getDashboardAuthSession(token)).toBeNull();
    expect(await signIn({ email: "dev@example.org", email_verified: true })).toMatch(/sso_access_denied$/);
    expect(await signIn({ email: "boss@example.org", email_verified: true })).toMatch(/\/dashboard$/);
  });

  it("does not let an older installation that never used SSO open it to everyone", async () => {
    store({ ...oidc, authMode: "password", ssoAdminEmails: ["boss@example.org"] });
    expect((await patch({ authMode: "sso" })).status).toBe(200);
    expect((await repo.getSettings()).ssoAccess).toBe("restricted");
  });

  it("refuses to disable password sign-in without an SSO administrator, and always allows recovery", async () => {
    const refused = await patch({ ...oidc, authMode: "sso" });
    expect(refused.status).toBe(400);
    expect((await refused.json()).error).toContain("SSO administrator");
    expect((await repo.getSettings()).authMode).toBe("password");
    expect((await patch({ ...oidc, authMode: "sso", ssoAdminGroups: ["Operators"] })).status).toBe(200);
    expect((await patch({ ssoAdminGroups: [] })).status).toBe(400);
    expect((await patch({ authMode: "password" })).status).toBe(200);

    // An existing installation in this state can still save other settings and recover.
    store({ ...oidc, authMode: "sso" });
    expect((await patch({ rtkEnabled: false })).status).toBe(200);
    expect((await patch({ authMode: "password" })).status).toBe(200);
  });

  it("rejects invalid rules and does not import access rules from a configuration file", async () => {
    for (const body of [{ ssoAccess: "everyone" }, { ssoAllowedEmails: ["example.org"] }, { ssoAllowedDomains: ["*.example.org"] },
      { ssoAllowedGroups: "Staff" }]) expect((await patch(body)).status).toBe(400);
    await patch({ ssoAllowedDomains: ["example.org"] });
    await repo.importDb({ settings: { ssoAccess: "anyone", ssoAllowedDomains: ["evil.test"] } });
    expect(await repo.getSettings()).toMatchObject({ ssoAccess: "restricted", ssoAllowedDomains: ["example.org"] });
  });
});
