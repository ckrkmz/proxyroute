import { createCipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const managerPath = require.resolve("../../src/mitm/manager.js");
const pathsPath = require.resolve("../../src/mitm/paths.js");
const machineId = require("node-machine-id");
const sha256 = (value, encoding) => createHash("sha256").update(value).digest(encoding);

let dataDir, keyFile, lookupId, settings, update;
function loadManager() {
  delete require.cache[managerPath];
  delete require.cache[pathsPath];
  const manager = require(managerPath);
  manager.initDbHooks(async () => settings, update);
  return manager;
}

beforeEach(() => {
  dataDir = fs.mkdtempSync(join(tmpdir(), "mitm-fixture-"));
  keyFile = join(dataDir, "mitm-sudo-key");
  vi.stubEnv("DATA_DIR", dataDir);
  vi.stubEnv("MITM_SERVER_PATH", "");
  lookupId = vi.spyOn(machineId, "machineIdSync");
  settings = {};
  update = vi.fn(async (patch) => Object.assign(settings, patch));
  // Exercise password persistence through the process reuse path, without launching a server.
  fs.mkdirSync(join(dataDir, "mitm"));
  fs.writeFileSync(join(dataDir, "mitm", ".mitm.pid"), String(process.pid));
});

afterEach(() => {
  delete require.cache[managerPath];
  delete require.cache[pathsPath];
  delete globalThis.__mitmSudoPassword;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(dataDir, { force: true, recursive: true });
});

describe("MITM credential key", () => {
  it("uses a persistent private random key when the machine ID is unavailable", async () => {
    lookupId.mockImplementation(() => { throw new Error("fixture machine ID unavailable"); });
    const password = randomBytes(16).toString("hex") + "✓";
    await loadManager().startServer(null, password);
    const key = fs.readFileSync(keyFile);
    expect(key).toHaveLength(32);
    if (process.platform !== "win32") expect(fs.statSync(keyFile).mode & 0o777).toBe(0o600);

    let restarted = loadManager();
    expect(await restarted.loadEncryptedPassword()).toBe(password);
    await restarted.startServer(null, password);
    expect(fs.readFileSync(keyFile)).toEqual(key);

    lookupId.mockReturnValue("fixture-machine");
    restarted = loadManager();
    expect(await restarted.loadEncryptedPassword()).toBe(password);
    fs.unlinkSync(keyFile);
    expect(await restarted.loadEncryptedPassword()).toBeNull();
    expect(fs.existsSync(keyFile)).toBe(false);
  });

  it("preserves machine ID ciphertext without creating a key file", async () => {
    const machineHash = sha256("fixture-machine", "hex");
    lookupId.mockImplementation((raw) => raw ? "fixture-machine" : machineHash);
    const password = randomBytes(16).toString("hex");
    const iv = randomBytes(12);
    const legacy = createCipheriv("aes-256-gcm", sha256(machineHash + "proxyroute-mitm-pwd"), iv);
    const ciphertext = Buffer.concat([legacy.update(password), legacy.final()]);
    settings.mitmSudoEncrypted = [iv, legacy.getAuthTag(), ciphertext].map((part) => part.toString("hex")).join(":");
    const manager = loadManager();
    expect(await manager.loadEncryptedPassword()).toBe(password);
    await manager.startServer(null, password);
    expect(settings.mitmSudoEncrypted.split(":")).toHaveLength(3);
    expect(await loadManager().loadEncryptedPassword()).toBe(password);
    expect(fs.existsSync(keyFile)).toBe(false);
  });

  it("rejects obsolete public-key ciphertext and refuses to save without a valid key", async () => {
    lookupId.mockReturnValue("");
    // A fixed AES-GCM record for an inert fixture value from the retired format.
    settings.mitmSudoEncrypted = "0fe2bcd75097f992bcaa50a5:d721f6c30c7f431d8801fe66a803d0f9:9a214d680a0f77b3f32d238d5151";
    const manager = loadManager();
    lookupId.mockImplementationOnce(() => { throw new Error("fixture machine ID unavailable"); });
    expect(await manager.loadEncryptedPassword()).toBeNull();
    expect(await manager.loadEncryptedPassword()).toBeNull();
    expect(fs.existsSync(keyFile)).toBe(false);

    fs.writeFileSync(keyFile, randomBytes(31), { mode: 0o600 });
    await manager.startServer(null, randomBytes(16).toString("hex"));
    expect(update).not.toHaveBeenCalled();
    expect(fs.statSync(keyFile).size).toBe(31);
  });
});

it("replaces a runtime server whose length matches but whose content differs", () => {
  const bundled = join(dataDir, "node_modules", "fixture-package", "server.js");
  const runtime = join(dataDir, "runtime", "mitm", "server.js");
  fs.mkdirSync(dirname(bundled), { recursive: true });
  fs.mkdirSync(dirname(runtime), { recursive: true });
  fs.writeFileSync(bundled, "// packaged");
  fs.writeFileSync(runtime, "// modified");
  expect(fs.statSync(runtime).size).toBe(fs.statSync(bundled).size);
  vi.stubEnv("MITM_SERVER_PATH", bundled);

  loadManager();

  expect(fs.readFileSync(runtime)).toEqual(fs.readFileSync(bundled));
});
