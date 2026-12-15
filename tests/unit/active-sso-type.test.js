import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activeSsoType } from "@/lib/auth/activeSsoType.js";
import { getOidcRuntimeConfig } from "@/lib/auth/oidc.js";
import { GET as status } from "@/app/api/auth/status/route.js";
import { POST as passwordLogin } from "@/app/api/auth/login/route.js";
import { GET as startSaml } from "@/app/api/auth/saml/start/route.js";
import { POST as samlAcs } from "@/app/api/auth/saml/acs/route.js";
import { GET as startOidc } from "@/app/api/auth/oidc/start/route.js";
import { GET as oidcCallback } from "@/app/api/auth/oidc/callback/route.js";

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  buildSamlAuthorizeUrl: vi.fn(),
  validateSamlResponse: vi.fn(),
  setDashboardAuthCookie: vi.fn(),
  cookieGet: vi.fn(),
  cookieSet: vi.fn(),
}));

vi.mock("@/lib/localDb", () => ({ getSettings: mocks.getSettings }));
vi.mock("@/lib/auth/saml.js", async (importOriginal) => ({
  ...await importOriginal(),
  buildSamlAuthorizeUrl: mocks.buildSamlAuthorizeUrl,
  validateSamlResponse: mocks.validateSamlResponse,
}));
vi.mock("next/headers", () => ({
  cookies: async () => ({ set: mocks.cookieSet, delete: vi.fn(), get: mocks.cookieGet }),
}));
vi.mock("@/lib/auth/dashboardPassword", () => ({
  getInitialPassword: () => "configured",
  usesDefaultPassword: async () => false,
  matchesDashboardPassword: async () => true,
}));
vi.mock("@/lib/auth/dashboardSession", () => ({
  getDashboardAuthSession: async () => null,
  shouldUseSecureCookie: () => true,
  setDashboardAuthCookie: mocks.setDashboardAuthCookie,
}));
vi.mock("@/lib/auth/loginLimiter", () => ({
  checkLock: () => ({ locked: false }),
  reserveLoginAttempt: () => ({ locked: false, release: vi.fn() }),
  recordFail: vi.fn(),
  recordSuccess: vi.fn(),
  getClientIp: vi.fn(),
}));
vi.mock("@/dashboardGuard", () => ({
  isLocalPasswordSetup: vi.fn(),
  hasValidCliToken: async () => false,
  requireDashboardIngress: async () => null,
}));
vi.mock("@/lib/observability/audit", () => ({ audit: vi.fn(), sessionActor: vi.fn() }));

const origin = "https://router.example.test";
const configured = {
  oidcIssuerUrl: "https://idp.example.test/oidc",
  oidcClientId: "test-client",
  oidcClientSecret: "test-secret",
  samlEntryPoint: "https://idp.example.test/saml",
  samlCert: "test-cert",
};

function errorCode(response) {
  return new URL(response.headers.get("location")).searchParams.get("error");
}

describe("active dashboard SSO method", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("BASE_URL", origin);
    mocks.cookieGet.mockReturnValue({ value: "state" });
    mocks.buildSamlAuthorizeUrl.mockResolvedValue({ authorizeUrl: configured.samlEntryPoint, requestId: "state" });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    [undefined, undefined, null, true],
    ["password", "oidc", null, true],
    ["password", "saml", null, true],
    ["oidc", undefined, "oidc", false],
    ["oidc", "oidc", "oidc", false],
    ["oidc", "saml", "saml", false],
    ["saml", undefined, "saml", false],
    ["saml", "saml", "saml", false],
    ["saml", "oidc", "oidc", false],
    ["sso", undefined, "oidc", false],
    ["sso", "oidc", "oidc", false],
    ["sso", "saml", "saml", false],
    ["both", undefined, "oidc", true],
    ["both", "oidc", "oidc", true],
    ["both", "saml", "saml", true],
    ["both", "unknown", null, true],
  ])("honors authMode %s and ssoType %s", async (authMode, ssoType, type, passwordAvailable) => {
    const settings = { ...configured, authMode, ssoType };
    mocks.getSettings.mockResolvedValue(settings);
    expect(activeSsoType(settings)).toBe(type);
    expect(Boolean(await getOidcRuntimeConfig())).toBe(type === "oidc");
    expect(await (await status()).json()).toMatchObject({
      oidcConfigured: type === "oidc",
      samlConfigured: type === "saml",
    });
    const password = await passwordLogin(new Request(origin, { method: "POST", body: '{"password":"test"}' }));
    expect(password.ok).toBe(passwordAvailable);
    const saml = await startSaml(new Request(origin));
    if (type === "saml") expect(saml.headers.get("location")).toBe(configured.samlEntryPoint);
    else expect(errorCode(saml)).toBe("saml_not_configured");
  });

  it("keeps password login available when the selected SSO method is unconfigured", async () => {
    mocks.getSettings.mockResolvedValue({ authMode: "sso", ssoType: "oidc" });
    expect(await getOidcRuntimeConfig()).toBeNull();
    expect((await passwordLogin(new Request(origin, { method: "POST", body: '{"password":"test"}' }))).ok).toBe(true);
  });

  it("does not validate a SAML response after switching to OIDC", async () => {
    mocks.getSettings.mockResolvedValue({ ...configured, authMode: "both", ssoType: "oidc" });
    const form = new FormData();
    form.set("SAMLResponse", "test-assertion");
    expect(errorCode(await samlAcs(new Request(origin, { method: "POST", body: form })))).toBe("saml_not_configured");
    expect(mocks.validateSamlResponse).not.toHaveBeenCalled();
    expect(mocks.setDashboardAuthCookie).not.toHaveBeenCalled();
  });

  it("scopes the cross-site SAML cookie to ACS and clears it when the response lacks state", async () => {
    mocks.getSettings.mockResolvedValue({ ...configured, authMode: "both", ssoType: "saml" });
    const options = { httpOnly: true, secure: true, sameSite: "none", path: "/api/auth/saml/acs", maxAge: 600 };
    await startSaml(new Request(origin));
    expect(mocks.cookieSet).toHaveBeenCalledWith("saml_state", "state", options);
    mocks.cookieGet.mockReturnValue(undefined);
    const form = new FormData();
    form.set("SAMLResponse", "test-assertion");
    const response = await samlAcs(new Request(`${origin}${options.path}`, { method: "POST", body: form }));
    expect(response.status).toBe(303);
    expect(errorCode(response)).toBe("saml_missing_state");
    expect(mocks.cookieSet).toHaveBeenLastCalledWith("saml_state", "", { ...options, maxAge: 0 });
    expect(mocks.validateSamlResponse).not.toHaveBeenCalled();
    expect(mocks.setDashboardAuthCookie).not.toHaveBeenCalled();
  });

  it("does not start or complete OIDC after switching to SAML", async () => {
    mocks.getSettings.mockResolvedValue({ ...configured, authMode: "both", ssoType: "saml" });
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(errorCode(await startOidc(new Request(origin)))).toBe("oidc_not_configured");
    expect(errorCode(await oidcCallback(new Request(`${origin}?code=example&state=state`)))).toBe("oidc_not_configured");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.setDashboardAuthCookie).not.toHaveBeenCalled();
  });
});
