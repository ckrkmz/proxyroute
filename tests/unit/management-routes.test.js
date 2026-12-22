import { beforeEach, describe, expect, it, vi } from "vitest";
import * as inbox from "@/app/api/notifications/route.js";
import * as channels from "@/app/api/notifications/channels/route.js";
import * as channelTest from "@/app/api/notifications/channels/test/route.js";
import * as notificationSettings from "@/app/api/notifications/settings/route.js";
import * as mutes from "@/app/api/notifications/mutes/route.js";
import * as debug from "@/app/api/settings/debug-logging/route.js";
import * as database from "@/app/api/settings/database/route.js";
import * as disk from "@/app/api/settings/database/disk-space/route.js";
import { dashboardRole, requireDashboardAdmin } from "@/dashboardGuard";
import { getNotificationsRepo, updateDebugCaptureWindow } from "@/lib/db/index.js";
import { verifyDashboardPassword } from "@/lib/auth/dashboardSession";
import { exportDb, importDb } from "@/lib/localDb";
import { openConfiguration } from "@/lib/db/helpers/configurationBackup";
import { exportConfigurationSummary } from "@/lib/db/repos/configurationSummary";
import { getDiskSpace } from "@/lib/diskSpace";
import { audit, auditActor } from "@/lib/observability/audit.js";

vi.mock("@/dashboardGuard", () => ({ dashboardRole: vi.fn(), requireDashboardAdmin: vi.fn() }));
vi.mock("@/lib/db/index.js", () => ({ getNotificationsRepo: vi.fn(), updateDebugCaptureWindow: vi.fn() }));
vi.mock("@/lib/auth/dashboardSession", () => ({ verifyDashboardPassword: vi.fn() }));
vi.mock("@/lib/localDb", () => ({ exportDb: vi.fn(), importDb: vi.fn(), getSettings: vi.fn() }));
vi.mock("@/lib/db/helpers/configurationBackup", async original => ({
  ...await original(), openConfiguration: vi.fn(),
}));
vi.mock("@/lib/db/repos/configurationSummary", () => ({ exportConfigurationSummary: vi.fn() }));
vi.mock("@/lib/network/outboundProxy", () => ({ applyOutboundProxyEnv: vi.fn() }));
vi.mock("@/lib/diskSpace", () => ({ getDiskSpace: vi.fn() }));
vi.mock("@/lib/observability/audit.js", () => ({ audit: vi.fn(), auditActor: vi.fn(), describeAudit: vi.fn(),
  beginAudit: async () => ({}), finishAudit: async () => {} }));

const repo = {
  inbox: vi.fn(), markRead: vi.fn(), channel: vi.fn(), deleteChannel: vi.fn(), insertChannel: vi.fn(),
  claim: vi.fn(), channels: vi.fn(), mutes: vi.fn(), deleteMute: vi.fn(), insertMute: vi.fn(),
  saveThresholds: vi.fn(), thresholds: vi.fn(),
};
const password = "dashboard password fixture";
const backupPassword = "separate backup passphrase fixture";
const identity = { actor: "password-admin", actorRole: "admin" };
const injectedId = "client-supplied-request-id";
const privateText = "synthetic private error detail";
const backupPath = "/settings/database";

function request(path, method = "GET", body, options = {}) {
  const headers = { "X-Request-Id": injectedId };
  if (options.json !== false) headers["Content-Type"] = "application/json";
  Object.assign(headers, options.headers);
  return new Request("http://localhost/api" + path, {
    method, headers, body: options.raw ? body : JSON.stringify(body), duplex: "half",
  });
}

async function assertResponse(response, status, body) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  const id = response.headers.get("X-Request-Id");
  expect(id).toMatch(/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/);
  expect(id).not.toBe(injectedId);
  expect(await response.json()).toEqual(body);
  return id;
}

function backupRequest(action, options) {
  return request(backupPath, "POST", { password, backupPassword, ...action }, options);
}

beforeEach(() => {
  vi.resetAllMocks();
  dashboardRole.mockResolvedValue("viewer");
  requireDashboardAdmin.mockResolvedValue(null);
  getNotificationsRepo.mockResolvedValue(repo);
  auditActor.mockResolvedValue(identity);
  verifyDashboardPassword.mockImplementation(async value => value === password);
});

describe("notification management", () => {
  it("applies authorization before inspecting invalid JSON or querying the repository", async () => {
    requireDashboardAdmin.mockResolvedValue(Response.json({ error: "Administrator required" }, {
      status: 403, headers: { "X-Guard": "preserved" },
    }));
    const req = request("/notifications/channels", "POST", '{"secret":', { raw: true });
    const response = await channels.POST(req);
    await assertResponse(response, 403, { error: "Administrator required" });
    expect(response.headers.get("X-Guard")).toBe("preserved");
    expect(req.bodyUsed).toBe(false);
    expect(getNotificationsRepo).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("keeps the viewer inbox and passes only a validated cursor", async () => {
    const snapshot = { notifications: [{ id: 5 }], unread: 1 };
    repo.inbox.mockReturnValue(snapshot);
    const first = await assertResponse(await inbox.GET(request("/notifications?before=7")), 200, snapshot);
    expect(repo.inbox).toHaveBeenCalledWith(7);
    const bad = await assertResponse(await inbox.GET(request("/notifications?before=7&before=9")), 400, { error: "Invalid cursor" });
    expect(bad).not.toBe(first);
    expect(repo.inbox).toHaveBeenCalledTimes(1);
    await assertResponse(await inbox.PATCH(request("/notifications", "PATCH", { id: "5" })),
      400, { error: "Invalid notification ID" });
    await assertResponse(await inbox.PATCH(request("/notifications", "PATCH", { id: 5 })), 200, { ok: true });
    expect(repo.markRead).toHaveBeenCalledWith(5, expect.any(Number));
  });

  it("keeps channel media, audit, success and rate-limit contracts", async () => {
    const path = "/notifications/channels";
    const input = { kind: "telegram", perMinute: 1, token: "123:synthetic-secret-token-value", chatId: "-12345" };
    await assertResponse(await channels.POST(request(path, "POST", input, { json: false })),
      415, { error: "JSON content type required" });
    expect(audit).not.toHaveBeenCalled();
    await assertResponse(await channels.POST(request(path, "POST", { ...input, perMinute: "1" })),
      400, { error: "Invalid notification request" });
    expect(getNotificationsRepo).not.toHaveBeenCalled();
    const created = await channels.POST(request(path, "POST", input));
    const { id } = await created.clone().json();
    await assertResponse(created, 201, { id });
    expect(repo.insertChannel).toHaveBeenCalledWith(id, "telegram", { token: input.token, chatId: "-12345" }, 1);
    expect(audit.mock.calls.map(([, action, details]) => [action, details])).toEqual([
      ["notification.channel.add", { result: "failure" }],
      ["notification.channel.add", { result: "success" }],
    ]);
    repo.channel.mockReturnValueOnce({ id, perMinute: 1 });
    repo.claim.mockReturnValueOnce(null);
    await assertResponse(await channelTest.POST(request(path + "/test", "POST", { id })), 429, { ok: false });
    await assertResponse(await channelTest.POST(request(path + "/test", "POST", { id: "missing" })), 404, { ok: false });
    repo.deleteChannel.mockReturnValueOnce(1);
    await assertResponse(await channels.DELETE(request(path, "DELETE", { id })), 200, { ok: true });
    await assertResponse(await channels.DELETE(request(path, "DELETE", { id })), 404, { ok: false });
  });

  it("validates thresholds and mutes before writes and accepts the dashboard's empty selector", async () => {
    const settingsPath = "/notifications/settings";
    const mutePath = "/notifications/mutes";
    await assertResponse(await notificationSettings.PATCH(request(settingsPath, "PATCH", { minRequests: 1, errorPercent: 101 })),
      400, { error: "Invalid notification request" });
    await assertResponse(await mutes.POST(request(mutePath, "POST", { type: "", target: "", minutes: 5 })),
      400, { error: "Invalid notification request" });
    await assertResponse(await mutes.DELETE(request(mutePath, "DELETE", { id: [] })), 400, { error: "Invalid notification request" });
    expect(getNotificationsRepo).not.toHaveBeenCalled();
    await assertResponse(await notificationSettings.PATCH(request(settingsPath, "PATCH", {
      minRequests: 1, errorPercent: 100, unknown: "ignored",
    })), 200, { ok: true });
    expect(repo.saveThresholds).toHaveBeenCalledWith({ minRequests: 1, errorPercent: 100 });
    await assertResponse(await mutes.POST(request(mutePath, "POST", { type: "", target: "gateway", minutes: 5 })),
      201, { ok: true });
    expect(repo.insertMute).toHaveBeenCalledWith(null, "gateway", expect.any(Number));
    repo.deleteMute.mockReturnValueOnce(1);
    await assertResponse(await mutes.DELETE(request(mutePath, "DELETE", { id: 1 })), 200, { ok: true });
  });

  it("correlates a repository failure without reflecting request data or exception text", async () => {
    getNotificationsRepo.mockRejectedValueOnce(new Error(privateText));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const id = await assertResponse(await inbox.GET(request("/notifications?before=7")), 500, { error: "Internal server error" });
      expect(log.mock.calls).toEqual([["[management-api]", { route: "notifications.list", requestId: id, status: 500 }]]);
    } finally { log.mockRestore(); }
  });
});

describe("settings management", () => {
  it("requires credentials for debug changes and preserves the existing debug contract", async () => {
    const path = "/settings/debug-logging";
    const invalid = request(path, "POST", { minutes: "15" });
    requireDashboardAdmin.mockResolvedValueOnce(Response.json({ error: "Unauthorized" }, { status: 401 }));
    await assertResponse(await debug.POST(invalid), 401, { error: "Unauthorized" });
    expect(invalid.bodyUsed).toBe(false);
    expect(requireDashboardAdmin).toHaveBeenCalledWith(invalid, { requireCredential: true });
    await assertResponse(await debug.POST(invalid), 400, { error: "minutes must be an integer from 1 to 1440" });
    expect(updateDebugCaptureWindow).not.toHaveBeenCalled();
    const started = await debug.POST(request(path, "POST", { minutes: 15 }, { json: false }));
    const until = updateDebugCaptureWindow.mock.calls[0][0];
    expect(Date.parse(until)).toBeGreaterThan(Date.now());
    await assertResponse(started, 200, { debugBodyLoggingUntil: until });
    await assertResponse(await debug.DELETE(request(path, "DELETE")), 200, { debugBodyLoggingUntil: null });
    expect(updateDebugCaptureWindow).toHaveBeenLastCalledWith(null);
    expect(audit.mock.calls.map(([, action]) => action)).toEqual(["debug.enable", "debug.disable"]);
  });

  it("correlates disk metrics and safely reports disk errors", async () => {
    const path = backupPath + "/disk-space";
    const data = { freeBytes: 300, totalBytes: 500, dbBytes: 10, level: "ok" };
    getDiskSpace.mockResolvedValueOnce(data).mockRejectedValueOnce(new Error(privateText));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await assertResponse(await disk.GET(request(path)), 200, data);
      const id = await assertResponse(await disk.GET(request(path)), 503, { error: "Disk space information unavailable" });
      expect(log.mock.calls).toEqual([["[management-api]", { route: "database.disk-space", requestId: id, status: 503 }]]);
    } finally { log.mockRestore(); }
  });

  it("preserves database summary, encrypted backup and restore response shapes", async () => {
    const summary = { format: "proxyroute-configuration-summary-v1", restorable: false };
    const archive = { format: "proxyroute-configuration-v1", salt: "salt fixture", ciphertext: "ciphertext fixture" };
    const payload = { settings: {} };
    exportConfigurationSummary.mockResolvedValue(summary);
    exportDb.mockResolvedValue(archive);
    openConfiguration.mockResolvedValue(payload);
    await assertResponse(await database.GET(request(backupPath)), 405, {
      error: "Use the dashboard to export a configuration summary or encrypted backup.",
    });
    await assertResponse(await database.POST(backupRequest({ action: "summary" }, { json: false })), 200, summary);
    await assertResponse(await database.POST(backupRequest({ action: "export" })), 200, archive);
    await assertResponse(await database.POST(backupRequest({ action: "import", archive: summary })), 400, {
      error: "A configuration summary cannot be restored. Select an encrypted backup.",
    });
    await assertResponse(await database.POST(backupRequest({ action: "import", archive: [] })), 400, {
      error: "Invalid backup, unsupported format or incorrect backup password.",
    });
    expect(openConfiguration).not.toHaveBeenCalled();
    await assertResponse(await database.POST(backupRequest({ action: "import", archive })), 200, { success: true });
    expect(openConfiguration).toHaveBeenCalledWith(backupPassword, archive);
    expect(importDb).toHaveBeenCalledWith(payload);
    expect(audit.mock.calls.map(([, action, detail]) => [action, detail])).toEqual([
      ["db.summary", { identity, result: "success" }],
      ["db.export", { identity, result: "success" }],
      ["db.import", { identity, result: "failure" }],
      ["db.import", { identity, result: "failure" }],
      ["db.import", { identity, result: "success" }],
    ]);
  });

  it("retains the inclusive 24 MiB database limit and rejects larger bodies before password verification", async () => {
    const maxBytes = 24 * 1024 * 1024;
    const bytes = new TextEncoder().encode(JSON.stringify({ action: "summary", password }));
    const pad = new Uint8Array(1024 * 1024).fill(32);
    function paddedBody(size) {
      let remaining = size - bytes.length;
      return new ReadableStream({
        start(controller) { controller.enqueue(bytes); },
        pull(controller) {
          if (remaining === 0) return controller.close();
          const length = Math.min(pad.length, remaining);
          controller.enqueue(pad.subarray(0, length));
          remaining -= length;
        },
      });
    }
    exportConfigurationSummary.mockResolvedValue({ restorable: false });
    await assertResponse(await database.POST(request(backupPath, "POST", paddedBody(maxBytes), { raw: true })),
      200, { restorable: false });
    for (const req of [
      request(backupPath, "POST", paddedBody(maxBytes + 1), { raw: true }),
      backupRequest({ action: "summary" }, { headers: { "Content-Length": String(maxBytes + 1) } }),
    ]) {
      await assertResponse(await database.POST(req), 400, { error: "Invalid or oversized backup request." });
    }
    expect(verifyDashboardPassword).toHaveBeenCalledTimes(1);
    expect(exportConfigurationSummary).toHaveBeenCalledTimes(1);
  });
});
