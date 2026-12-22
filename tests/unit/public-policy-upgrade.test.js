import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ingress from "../../public-ingress.cjs";

let dir, db, repo, settings;
beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-public-policy-"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "");
  vi.resetModules();
  repo = await import("@/lib/db/index.js");
  settings = await import("@/lib/db/repos/settingsRepo.js");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
});
afterEach(() => {
  db.close();
  delete global._dbAdapter;
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const publish = () => vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "api.example.com");

it("starts a new public installation with the protective limits", async () => {
  publish();
  expect(await settings.ensurePublicPolicy()).toEqual(ingress.defaults);
});

it("keeps an already public installation without limits until an administrator acts", async () => {
  await repo.createApiKey("client", "machine");
  publish();
  expect(await settings.ensurePublicPolicy()).toEqual(ingress.unlimited);
  await settings.updateSettings({ publicPolicy: ingress.defaults });
  expect(await settings.ensurePublicPolicy()).toEqual(ingress.defaults);
});

it("protects a private installation that is published after the upgrade", async () => {
  await repo.createApiKey("client", "machine");
  expect(await settings.ensurePublicPolicy()).toEqual(ingress.defaults);
  publish();
  expect(await settings.ensurePublicPolicy()).toEqual(ingress.defaults);
});

it("never replaces a stored policy or revokes sessions", async () => {
  const policy = { ...ingress.unlimited, bodyMiB: 8, maxOutput: 8192 };
  await settings.updateSettings({ publicPolicy: policy, sessionEpoch: 0 });
  const before = await settings.getSettings();
  publish();
  expect(await settings.ensurePublicPolicy()).toEqual(policy);
  expect(await settings.getSettings()).toEqual(before);
});
