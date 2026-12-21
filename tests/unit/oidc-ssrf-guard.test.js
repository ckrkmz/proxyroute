import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  assertOidcUrlAllowed, exchangeOidcCode, fetchOidcDiscovery, probeOidcClientSecret, verifyOidcIdToken,
} from "@/lib/auth/oidc.js";
import { POST } from "@/app/api/auth/oidc/test/route.js";

const { lookup, getSettings } = vi.hoisted(() => ({ lookup: vi.fn(), getSettings: vi.fn() }));
vi.mock("node:dns", () => ({ default: { promises: { lookup } } }));
vi.mock("@/lib/localDb", () => ({ getSettings }));
vi.mock("@/dashboardGuard", () => ({ requireDashboardAdmin: async () => null }));

const host = "idp.example.test";
const issuer = `https://${host}/realm`;
const tokenEndpoint = `https://${host}/token`;
const clientSecret = "fixture-client-credential";
const fetchMock = vi.fn();
const ipv4 = (...octets) => ({ address: octets.join("."), family: 4 });
const privateAddress = ipv4(10, 0, 0, 5);
const publicAddress = ipv4(93, 184, 216, 34); // Mocked resolver and fetch; no socket is opened.

function testRequest() {
  return new Request("https://router.example.test/api/auth/oidc/test", { method: "POST", body: "{}" });
}

describe("OIDC outbound URL policy", () => {
  beforeEach(() => {
    vi.stubEnv("OIDC_ALLOWED_HOSTS", "");
    vi.stubEnv("BASE_URL", "");
    vi.stubEnv("NEXT_PUBLIC_BASE_URL", "");
    vi.stubGlobal("fetch", fetchMock.mockReset());
    lookup.mockReset().mockResolvedValue([publicAddress]);
    getSettings.mockResolvedValue({ oidcIssuerUrl: issuer, oidcClientId: "client", oidcClientSecret: clientSecret });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("allows HTTP to an exact allowlisted host with a private address, ignoring case, port and trailing dot", async () => {
    vi.stubEnv("OIDC_ALLOWED_HOSTS", "other.example.test, IDP.EXAMPLE.TEST.:8443");
    lookup.mockResolvedValue([privateAddress]);
    await expect(assertOidcUrlAllowed(`http://${host}.:8080/`)).resolves.toBeInstanceOf(URL);
    await expect(assertOidcUrlAllowed(`https://sub.${host}/`)).rejects.toThrow("OIDC URL not allowed");
  });

  it.each([
    ["link-local metadata", ipv4(169, 254, 169, 254)],
    ["loopback", ipv4(127, 1, 2, 3)],
    ["unspecified", ipv4(0, 0, 0, 0)],
    ["IPv4-mapped loopback", { address: `::ffff:${ipv4(127, 1, 2, 3).address}`, family: 6 }],
  ])("rejects an allowlisted host when any DNS answer is %s", async (_kind, blocked) => {
    vi.stubEnv("OIDC_ALLOWED_HOSTS", host);
    lookup.mockResolvedValue([privateAddress, blocked]);
    await expect(assertOidcUrlAllowed(issuer)).rejects.toThrow("OIDC URL not allowed");
  });

  it("rejects a blocked literal even when listed", async () => {
    const { address } = ipv4(127, 1, 2, 3);
    vi.stubEnv("OIDC_ALLOWED_HOSTS", address);
    await expect(assertOidcUrlAllowed(`https://${address}`)).rejects.toThrow("OIDC URL not allowed");
    expect(lookup).not.toHaveBeenCalled();
  });

  it("rejects private DNS answers and HTTP for unlisted hosts", async () => {
    lookup.mockResolvedValueOnce([privateAddress]);
    await expect(assertOidcUrlAllowed(issuer)).rejects.toThrow("OIDC URL not allowed");
    await expect(assertOidcUrlAllowed(`http://${host}`)).rejects.toThrow("OIDC URL not allowed");
    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it.each(["unlisted private", "missing"])("never sends a stored secret to a %s token endpoint", async (kind) => {
    const endpoint = kind === "missing" ? undefined : "https://token.example.test/oauth";
    lookup.mockResolvedValueOnce([publicAddress]).mockResolvedValueOnce([privateAddress]);
    fetchMock.mockResolvedValueOnce(Response.json({ token_endpoint: endpoint }));
    const response = await POST(testRequest());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain(clientSecret);
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      `${issuer}/.well-known/openid-configuration`,
      expect.objectContaining({ cache: "no-store", redirect: "manual", strictTls: true, dispatcher: expect.anything() }),
    );
  });

  it("does not follow a discovery redirect", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: tokenEndpoint } }));
    await expect(fetchOidcDiscovery(issuer)).rejects.toThrow("redirects are not allowed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it.each([exchangeOidcCode, probeOidcClientSecret])("does not follow a token redirect in %s", async (postToken) => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 307, headers: { Location: issuer } }));
    await expect(postToken({ tokenEndpoint, clientSecret })).rejects.toThrow("redirects are not allowed");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][1].redirect).toBe("manual");
  });

  it("does not relay a token server's error description in the test response", async () => {
    fetchMock.mockResolvedValueOnce(Response.json({ token_endpoint: tokenEndpoint }))
      .mockResolvedValueOnce(Response.json({
        error: "invalid_client", error_description: `Invalid client secret: ${clientSecret}`,
      }, { status: 400 }));
    const data = await (await POST(testRequest())).json();
    expect(data).toMatchObject({ ok: false, clientSecretTested: true, clientSecretValid: false });
    expect(JSON.stringify(data)).not.toContain(clientSecret);
  });

  it("blocks private JWKS before looking up keys", async () => {
    lookup.mockResolvedValue([privateAddress]);
    await expect(verifyOidcIdToken({ jwksUri: `${issuer}/jwks` })).rejects.toThrow("OIDC URL not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("accepts a valid signed identity only when its nonce belongs to this authentication request", async () => {
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const jwks = { keys: [{ ...await exportJWK(publicKey), alg: "RS256", kid: "offline-oidc" }] };
    const idToken = await new SignJWT({ nonce: "expected-nonce" })
      .setProtectedHeader({ alg: "RS256", kid: "offline-oidc" })
      .setIssuer(issuer).setAudience("client").setSubject("fixture-user").setIssuedAt().setExpirationTime("2m")
      .sign(privateKey);
    fetchMock.mockImplementation(async () => Response.json(jwks));
    const claims = { idToken, issuer, audience: "client", jwksUri: `${issuer}/jwks` };
    await expect(verifyOidcIdToken({ ...claims, nonce: "expected-nonce" })).resolves.toMatchObject({ sub: "fixture-user" });
    await expect(verifyOidcIdToken({ ...claims, nonce: "unrelated-nonce" })).rejects.toThrow("Invalid OIDC nonce");
  });
});
