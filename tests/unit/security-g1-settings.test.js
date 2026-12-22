import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ getSettings: vi.fn(), updateSettings: vi.fn() }));
vi.mock("@/lib/localDb", () => db);
vi.mock("@/dashboardGuard", () => ({ requireDashboardAdmin: vi.fn() }));
vi.mock("@/lib/observability/audit", () => ({ audit: vi.fn(), auditActor: vi.fn(), describeAudit: vi.fn(),
  beginAudit: async () => ({}), finishAudit: async () => {} }));
vi.mock("@/lib/headroom/transport.js", () => ({ validateHeadroomUrl: vi.fn() }));
vi.mock("open-sse/services/combo.js", () => ({ resetComboRotation: vi.fn() }));

it("keeps the MITM sudo ciphertext out of GET and PATCH settings responses", async () => {
  const settings = { mitmSudoEncrypted: randomUUID(), password: randomUUID(), oidcClientSecret: randomUUID(), mitmEnabled: true };
  db.getSettings.mockResolvedValue(settings);
  db.updateSettings.mockResolvedValue(settings);
  const { GET, PATCH } = await import("@/app/api/settings/route.js");

  for (const response of [await GET(), await PATCH({ json: async () => ({ mitmSudoEncrypted: randomUUID() }) })]) {
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.mitmEnabled).toBe(true);
    for (const key of ["mitmSudoEncrypted", "password", "oidcClientSecret"]) expect(result).not.toHaveProperty(key);
  }
  expect(db.updateSettings).toHaveBeenCalledWith({}, { providerRouting: undefined });
});
