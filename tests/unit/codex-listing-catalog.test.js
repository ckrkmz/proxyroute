import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PROVIDER_MODELS } from "open-sse/config/providerModels.js";

const db = vi.hoisted(() => ({
  getProviderConnections: vi.fn(), getModelAliases: vi.fn(),
  getCombos: vi.fn(), getCustomModels: vi.fn(),
}));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/models", () => db);
vi.mock("@/lib/disabledModelsDb", () => ({ getDisabledModels: async () => ({}) }));
vi.mock("@/sse/services/keyAccess.js", () => ({
  getKeyAccessContext: async () => null, filterModelsListForKey: async (_, models) => models,
}));
const tokens = vi.hoisted(() => ({ refreshCodexToken: vi.fn(), updateProviderCredentials: vi.fn() }));
// The real per-connection lock, persisting through the mocked writer (no stored row to adopt).
vi.mock("@/sse/services/tokenRefresh", async () => {
  const manager = await vi.importActual("open-sse/services/oauthCredentialManager.js");
  manager.setCredentialStore({ save: (id, refreshed) => tokens.updateProviderCredentials(id, refreshed) });
  return { ...tokens, refreshRejectedCredentials: manager.refreshRejectedCredentials };
});

import { GET as dashboard } from "@/app/api/models/route";
import { GET as publicList } from "@/app/api/v1/models/route";
import { codexListingFilter } from "@/lib/codexListingCatalog";

const sol = "gpt-5.6-sol", terra = "gpt-5.6-terra", daybreak = "gpt-daybreak-blue-latest";
const account = (id, extra) => ({ provider: "codex", id, accessToken: id, ...extra });
const catalog = (...ids) => Response.json({ models: ids.map(slug => ({ slug })) });
const variants = base => [base, base + "[1m]", base + "-review"];
// Image and transcription models are not in the chat catalog and must stay listed.
const nonChat = PROVIDER_MODELS.cx.filter(model => model.kind && model.kind !== "llm").map(model => model.id);
let upstream;

beforeEach(async () => {
  await codexListingFilter([]); // No active accounts evicts previous account snapshots.
  vi.clearAllMocks();
  db.getModelAliases.mockResolvedValue({});
  db.getCustomModels.mockResolvedValue([]);
  db.getCombos.mockResolvedValue([]);
  upstream = vi.fn();
  vi.stubGlobal("fetch", (url, opts) => String(url).startsWith("https://chatgpt.com/backend-api/codex/models?")
    ? upstream(opts.headers.Authorization.slice(7)) : Promise.resolve(new Response(null, { status: 503 })));
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

async function listings() {
  const [d, p] = await Promise.all([dashboard(), publicList(new Request("http://localhost/v1/models"))]);
  expect([d.status, p.status]).toEqual([200, 200]);
  const published = (await p.json()).data.map(m => m.id);
  return {
    dashboard: (await d.json()).models.filter(m => m.provider === "cx").map(m => m.model).sort(),
    public: published.filter(id => id.startsWith("cx/")).map(id => id.slice(3)).sort(),
    published,
  };
}

it("both GETs publish the active account union, retaining base variants but not daybreak", async () => {
  db.getProviderConnections.mockResolvedValue([account("a"), account("b"), account("off", { isActive: false })]);
  upstream.mockImplementation(token => catalog(token === "a" ? sol : token === "b" ? terra : daybreak));
  // /v1/models is chat-only here; the dashboard list also carries image and STT models.
  const chat = [...variants(sol), ...variants(terra)].sort();
  const expected = [...chat, ...nonChat].sort();
  expect(await listings()).toMatchObject({ dashboard: expected, public: chat });
  expect(await listings()).toMatchObject({ dashboard: expected, public: chat });
  expect(upstream.mock.calls.flat().sort()).toEqual(["a", "b"]);
});

it("a failed account does not suppress the successful catalog, customs, aliases or combos", async () => {
  db.getProviderConnections.mockResolvedValue([account("bad"), account("ok")]);
  db.getCustomModels.mockResolvedValue([{ providerAlias: "cx", id: "custom-seat" }]);
  db.getModelAliases.mockResolvedValue({ reserve: "cx/gpt-reserve" });
  db.getCombos.mockResolvedValue([{ name: "my-combo", models: ["cx/" + daybreak] }]);
  upstream.mockImplementation(token => token === "bad" ? new Response(null, { status: 401 }) : catalog(sol));
  const chat = [...variants(sol), "custom-seat", "gpt-reserve"].sort();
  const result = await listings();
  expect(result).toMatchObject({ dashboard: [...chat, ...nonChat].sort(), public: chat });
  expect(result.published).toContain("my-combo");
});

it("keeps image and transcription models listed while chat models follow the catalog", async () => {
  expect(nonChat).toEqual(expect.arrayContaining(["gpt-image-2", "gpt-6-sol-image", "transcribe"]));
  const visible = await codexListingFilter([account("a")]);
  upstream.mockImplementation(() => catalog(sol));
  const fresh = await codexListingFilter([account("b")]);
  for (const id of nonChat) expect(fresh(id)).toBe(true);
  expect(fresh(daybreak)).toBe(false);
  expect(visible).toBeTypeOf("function");
});

it("both GETs fall back to their static catalogs on network, 401 and malformed responses", async () => {
  db.getProviderConnections.mockResolvedValue(["network", "401", "parse"].map(id => account(id)));
  upstream.mockImplementation(token => {
    if (token === "network") throw new Error("offline");
    return token === "401" ? new Response(null, { status: 401 }) : Response.json({ unexpected: true });
  });
  const all = PROVIDER_MODELS.cx;
  const ids = rows => rows.map(m => m.id).sort();
  expect(await listings()).toMatchObject({
    dashboard: ids(all), public: ids(all.filter(m => (m.kind || m.type || "llm") === "llm")),
  });
});

it("refreshes and persists a rotated token only once across simultaneous listings", async () => {
  db.getProviderConnections.mockResolvedValue([account("old", { refreshToken: "refresh" })]);
  tokens.refreshCodexToken.mockResolvedValue({ accessToken: "new", refreshToken: "rotated", expiresIn: 90 });
  upstream.mockImplementation(token => token === "old" ? new Response(null, { status: 403 }) : catalog(sol));
  expect((await listings()).public).toEqual(variants(sol).sort());
  expect(upstream.mock.calls.flat()).toEqual(["old", "new"]);
  expect(tokens.updateProviderCredentials).toHaveBeenCalledExactlyOnceWith("old", {
    accessToken: "new", refreshToken: "rotated", expiresIn: 90,
  });
});

it("bounds cold start at two seconds and serves stale IDs during the hourly refresh", async () => {
  vi.useFakeTimers();
  const connections = [account("slow")];
  let complete;
  upstream.mockImplementation(() => new Promise(resolve => { complete = resolve; }));
  const first = codexListingFilter(connections);
  await vi.advanceTimersByTimeAsync(2_000);
  expect((await first)(daybreak)).toBe(true);
  expect((await codexListingFilter(connections))(daybreak)).toBe(true);
  complete(catalog(sol));
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(3_599_999);
  expect((await codexListingFilter(connections))(daybreak)).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect((await codexListingFilter(connections))(sol)).toBe(true);
  expect((await codexListingFilter(connections))(terra)).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(2);
  complete(catalog(terra));
  await vi.advanceTimersByTimeAsync(0);
  const visible = await codexListingFilter(connections);
  expect([visible(sol), visible(terra)]).toEqual([false, true]);
});

it("disabling an account removes its contribution before TTL expiry", async () => {
  upstream.mockImplementation(token => catalog(token === "a" ? sol : terra));
  await codexListingFilter([account("a"), account("b")]);
  const visible = await codexListingFilter([account("a"), account("b", { isActive: false })]);
  expect([visible(sol), visible(terra)]).toEqual([true, false]);
  expect((await codexListingFilter([]))(daybreak)).toBe(true);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it("distinguishes a valid empty catalog from a failed refresh", async () => {
  vi.useFakeTimers();
  const active = [account("empty")];
  upstream.mockResolvedValueOnce(catalog()).mockRejectedValueOnce(new Error("offline"));
  expect((await codexListingFilter(active))(sol)).toBe(false);
  await vi.advanceTimersByTimeAsync(3_600_000);
  await codexListingFilter(active);
  await vi.advanceTimersByTimeAsync(0);
  expect((await codexListingFilter(active))(sol)).toBe(true);
});
