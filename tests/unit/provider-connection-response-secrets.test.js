import dns from "node:dns";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, PUT } from "@/app/api/providers/[id]/route.js";
import { toProviderConnectionResponse } from "@/lib/providerConnectionResponse.js";

const { getProviderConnectionById, updateProviderConnection } = vi.hoisted(() => ({
  getProviderConnectionById: vi.fn(),
  updateProviderConnection: vi.fn(),
}));
vi.mock("@/models", () => ({ getProviderConnectionById, updateProviderConnection }));
vi.mock("@/lib/observability/providerAudit", () => ({ withProviderAudit: (handler) => handler }));

const proxyUrl = new URL("https://proxy.example.test/");
const relayUrl = new URL("https://relay.example.test/forward");
const mask = (url) => url.href.replace("://", "://***:***@");
const fixtureSecret = crypto.randomUUID();
const credentialed = (source) => {
  const url = new URL(source);
  url.username = "fixture";
  url.password = fixtureSecret;
  return url.href;
};

const connection = {
  id: "example",
  provider: "kiro",
  accessToken: "top-level-access",
  apiKey: "top-level-key",
  authType: "oauth",
  providerSpecificData: {
    clientId: "example-client",
    clientSecret: "saved-client-secret",
    sessionToken: "saved-session-token",
    authorization: fixtureSecret,
    headers: { "X-Provider": fixtureSecret },
    storageState: JSON.stringify({ cookies: [{ name: "session", value: fixtureSecret }] }),
    cookieHeader: fixtureSecret,
    connectionProxyUrl: credentialed(proxyUrl),
    secretAccessKey: "saved-aws-secret",
    authMethod: "idc",
    region: "us-east-1",
    profileArn: "example-profile",
    nested: {
      vercelRelayUrl: credentialed(relayUrl),
      refreshToken: "saved-refresh",
      servicePrivate_key: "private-key",
      tokenExpiresAt: 1234,
      tokenType: "bearer",
    },
    entries: [{ email: "user@example.test", cookies: ["saved-cookie"], apiKey: "saved-key" }],
  },
};

describe("provider connection response secrets", () => {
  beforeEach(() => {
    getProviderConnectionById.mockReset().mockResolvedValue(connection);
    updateProviderConnection.mockReset().mockImplementation(async (_, patch) => ({ ...connection, ...patch }));
  });

  it("redacts credentials from non-AWS connections, preserving metadata including expiry and type", () => {
    expect(toProviderConnectionResponse(connection)).toEqual({
      id: "example",
      provider: "kiro",
      authType: "oauth",
      providerSpecificData: {
        clientId: "example-client",
        headers: { "X-Provider": "***" },
        connectionProxyUrl: mask(proxyUrl),
        authMethod: "idc",
        region: "us-east-1",
        profileArn: "example-profile",
        nested: { tokenExpiresAt: 1234, tokenType: "bearer", vercelRelayUrl: mask(relayUrl) },
        entries: [{ email: "user@example.test" }],
      },
    });
  });

  it("keeps stored proxy userinfo when the legacy edit form echoes a masked URL or only toggles the proxy", async () => {
    for (const fields of [{ connectionProxyUrl: mask(proxyUrl) }, {}]) {
      const context = { params: Promise.resolve({ id: connection.id }) };
      const response = await PUT(new Request("https://router.example.test/api/providers/example", {
        method: "PUT",
        body: JSON.stringify({ connectionProxyEnabled: true, ...fields }),
      }), context);
      expect(response.status).toBe(200);
      expect((await response.json()).connection.providerSpecificData.connectionProxyUrl).toBe(mask(proxyUrl));
      expect(updateProviderConnection).toHaveBeenLastCalledWith(connection.id, {
        providerSpecificData: { ...connection.providerSpecificData, connectionProxyEnabled: true },
      });
    }
  });

  it("preserves redacted secrets when a client reads, edits and saves metadata", async () => {
    const url = "https://router.example.test/api/providers/example";
    const context = { params: Promise.resolve({ id: connection.id }) };
    const detail = await (await GET(new Request(url), context)).json();
    const metadata = detail.connection.providerSpecificData;
    metadata.region = "eu-central-1";
    metadata.nested.tokenExpiresAt = 5678;
    const response = await PUT(new Request(url, {
      method: "PUT",
      body: JSON.stringify({ providerSpecificData: metadata }),
    }), context);
    expect(response.status).toBe(200);
    expect((await response.json()).connection.providerSpecificData).toEqual(metadata);
    expect(updateProviderConnection).toHaveBeenCalledExactlyOnceWith(connection.id, {
      providerSpecificData: {
        ...connection.providerSpecificData,
        region: "eu-central-1",
        nested: { ...connection.providerSpecificData.nested, tokenExpiresAt: 5678 },
      },
    });
  });
});

beforeEach(() => { vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "93.184.216.34", family: 4 }]); });
afterEach(() => vi.restoreAllMocks());
