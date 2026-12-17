import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { unseal } from "@/lib/db/helpers/envelope.mjs";

let dir, file, keys, db, repo, privateData, keyFile;
const marker = () => randomBytes(24).toString("hex");
const row = id => db.get("SELECT * FROM providerConnections WHERE id=?", [id]);
const keyVersion = () => db.get("SELECT value FROM _meta WHERE key='providerKek'").value.split(":")[0];
function stop() {
  db?.close();
  db = null;
  delete global._dbAdapter;
  vi.resetModules();
}
async function start() {
  repo = await import("@/lib/db/index.js");
  db = await (await import("@/lib/db/driver.js")).getAdapter();
}
function legacy() {
  const conn = new DatabaseSync(file);
  conn.exec("CREATE TABLE _meta(key TEXT PRIMARY KEY, value TEXT); INSERT INTO _meta VALUES('schemaVersion','16'),('backupSchemaVersion','16')");
  conn.exec("CREATE TABLE providerConnections(id TEXT PRIMARY KEY,provider TEXT,authType TEXT,name TEXT,email TEXT,priority INTEGER,isActive INTEGER,data TEXT,createdAt TEXT,updatedAt TEXT)");
  for (const id of ["first", "second"]) conn.prepare("INSERT INTO providerConnections VALUES(?,'fixture','oauth','name',NULL,1,1,?,'now','now')").run(id, JSON.stringify(privateData));
  conn.close();
}
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-encryption-"));
  fs.mkdirSync(path.join(dir, "db"));
  file = path.join(dir, "db/data.sqlite");
  keys = path.join(dir, "separate-keys");
  keyFile = path.join(keys, "v1.key");
  privateData = { accessToken: marker(), apiKey: marker(), refreshToken: marker(), idToken: marker(),
    providerSpecificData: { cookies: [{ value: marker() }], futureCredential: marker() } };
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_DIR", keys);
  vi.stubEnv("INITIAL_PASSWORD", "test administrator password");
  stop();
});
afterEach(() => {
  stop();
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

it("upgrades v16, seals the previous snapshot, clears old pages and preserves credentials after restart", async () => {
  legacy();
  await start();
  const first = row("first").data;
  expect(first).not.toBe(row("second").data);
  expect(await repo.getProviderConnectionById("first")).toMatchObject(privateData);
  const backups = path.join(dir, "db/backups");
  const archive = path.join(backups, fs.readdirSync(backups)[0], "data.sqlite.enc");
  const clear = unseal({ key: fs.readFileSync(keyFile), version: 1 }, ["migration-backup", "data.sqlite"], fs.readFileSync(archive, "utf8"));
  expect(clear.includes(privateData.apiKey)).toBe(true);
  for (const name of fs.readdirSync(path.join(dir, "db"), { recursive: true })) {
    const f = path.join(dir, "db", name);
    if (!fs.statSync(f).isFile()) continue;
    for (const secret of JSON.stringify(privateData).match(/[0-9a-f]{48}/g)) expect(fs.readFileSync(f).includes(secret)).toBe(false);
  }
  stop();
  await start();
  expect(row("first").data).toBe(first);
  await repo.updateProviderConnection("first", { apiKey: privateData.apiKey });
  expect(row("first").data).not.toBe(first);
  const at = new Date().toISOString();
  await repo.writeConnectionObservation("first", at, Date.now(), null, null, null);
  expect(await repo.getProviderConnectionById("first")).toMatchObject({ ...privateData, lastSuccessAt: at });
});

it("rolls back a malformed legacy record and never stamps a partially converted database", async () => {
  legacy();
  const raw = new DatabaseSync(file);
  raw.exec("UPDATE providerConnections SET data='bad-json' WHERE id='second'");
  raw.close();
  await expect(start()).rejects.toMatchObject({ code: "ERR_GATEWAY_DB_STARTUP" });
  const saved = new DatabaseSync(file);
  expect(saved.prepare("SELECT value FROM _meta WHERE key='schemaVersion'").get().value).toBe("16");
  expect(JSON.parse(saved.prepare("SELECT data FROM providerConnections WHERE id='first'").get().data)).toEqual(privateData);
  saved.close();
});

it("refuses swapped records, identity edits, damaged data and missing or replaced key material", async () => {
  legacy();
  await start();
  const original = row("first");
  for (const [field, changed] of [["data", row("second").data], ["provider", "other"], ["authType", "apikey"], ["data", "{}"]]) {
    db.run("UPDATE providerConnections SET " + field + "=? WHERE id='first'", [changed]);
    await expect(repo.getProviderConnectionById("first")).rejects.toMatchObject({ code: "ERR_GATEWAY_DB_STARTUP" });
    db.run("UPDATE providerConnections SET " + field + "=? WHERE id='first'", [original[field]]);
  }
  stop();
  fs.renameSync(keyFile, keyFile + ".saved");
  await expect(start()).rejects.toThrow(/restore/i);
  expect(fs.existsSync(keyFile)).toBe(false);
  stop();
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  await expect(start()).rejects.toThrow(/restore/i);
});

it("rotates atomically, preserves historical keys and rejects version rollback", async () => {
  legacy();
  await start();
  const previous = row("first").data;
  const previousKey = fs.readFileSync(keyFile);
  db.exec("CREATE TRIGGER reject_second BEFORE UPDATE ON providerConnections WHEN OLD.id='second' BEGIN SELECT RAISE(ABORT,'test interruption'); END");
  stop();
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_VERSION", "2");
  await expect(start()).rejects.toThrow();
  stop();
  const saved = new DatabaseSync(file);
  expect(saved.prepare("SELECT data FROM providerConnections WHERE id='first'").get().data).toBe(previous);
  saved.exec("DROP TRIGGER reject_second");
  saved.close();
  await start();
  expect(keyVersion()).toBe("2");
  expect(fs.readFileSync(keyFile)).toEqual(previousKey);
  expect(row("first").data).not.toBe(previous);
  expect(await repo.getProviderConnectionById("second")).toMatchObject(privateData);
  stop();
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_VERSION", "1");
  await expect(start()).rejects.toThrow();
});

it("imports legacy JSON without leaving raw tokens in the original or copied backup", async () => {
  const fixture = { id: "first", provider: "fixture", authType: "oauth", ...privateData };
  fs.writeFileSync(path.join(dir, "db.json"), JSON.stringify({ providerConnections: [fixture] }));
  await start();
  expect(await repo.getProviderConnectionById("first")).toMatchObject(fixture);
  expect(fs.existsSync(path.join(dir, "db.json.enc"))).toBe(true);
  expect(fs.existsSync(path.join(dir, "db.json"))).toBe(false);
});

it("requires independently provisioned files in external mode", async () => {
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_MODE", "external");
  await expect(start()).rejects.toThrow(/restore/i);
  expect(fs.existsSync(keys)).toBe(false);
  stop();
  fs.mkdirSync(keys, { mode: 0o700 });
  fs.writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  await start();
  expect(keyVersion()).toBe("1");
});

it("migrates configuration without provider connections, rotates and restores it without plaintext snapshots", async () => {
  const secret = marker();
  const settings = { oidcClientSecret: secret, providerOverrides: { test: { headers: { custom: secret } } },
    outboundProxyUrl: "https://user:" + secret + "@example.invalid", auditRetentionDays: 10 };
  const raw = new DatabaseSync(file);
  raw.exec(`CREATE TABLE _meta(key TEXT PRIMARY KEY, value TEXT);
    INSERT INTO _meta VALUES('schemaVersion','16'),('backupSchemaVersion','16');
    CREATE TABLE settings(id INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE providerNodes(id TEXT PRIMARY KEY, type TEXT, name TEXT, data TEXT, createdAt TEXT, updatedAt TEXT);
    CREATE TABLE proxyPools(id TEXT PRIMARY KEY, isActive INTEGER, testStatus TEXT, data TEXT, createdAt TEXT, updatedAt TEXT)`);
  raw.prepare("INSERT INTO settings VALUES(1,?)").run(JSON.stringify(settings));
  raw.prepare("INSERT INTO providerNodes VALUES('node','fixture','example',?,'now','now')").run(JSON.stringify({ baseUrl: settings.outboundProxyUrl }));
  raw.prepare("INSERT INTO proxyPools VALUES('pool',1,'ok',?,'now','now')").run(JSON.stringify({ relaySecret: secret }));
  raw.close();
  await start();
  const verify = async () => {
    expect(await repo.getSettings()).toMatchObject(settings);
    expect((await repo.getProxyPoolById("pool")).relaySecret).toBe(secret);
    expect((await repo.getProviderNodeById("node")).baseUrl).toBe(settings.outboundProxyUrl);
    for (const table of ["settings", "providerNodes", "proxyPools"]) {
      const data = db.get("SELECT data FROM " + table).data;
      expect(data).not.toContain(secret);
      expect(JSON.parse(data)._sealedConfig).toMatch(new RegExp("^v1:" + keyVersion() + ":"));
    }
  };
  await verify();
  const backupDir = path.join(dir, "db/backups");
  expect(fs.readdirSync(path.join(backupDir, fs.readdirSync(backupDir)[0]))).toContain("data.sqlite.enc");
  const password = marker();
  const archive = await repo.exportDb(password);
  const currentSecret = marker();
  await repo.updateSettings({ oidcClientSecret: currentSecret, outboundProxyUrl: "https://other.invalid" });
  await repo.updateProxyPool("pool", { relaySecret: marker() });
  await repo.updateProviderNode("node", { baseUrl: "https://other.invalid" });
  const { openConfiguration } = await import("@/lib/db/helpers/configurationBackup.js");
  const payload = await openConfiguration(password, archive);
  expect(payload.settings).not.toHaveProperty("oidcClientSecret");
  await repo.importDb(payload);
  settings.oidcClientSecret = currentSecret;
  await verify();
  stop();
  vi.stubEnv("PROXYROUTE_PROVIDER_KEY_VERSION", "2");
  await start();
  expect(keyVersion()).toBe("2");
  await verify();
  db.run("UPDATE proxyPools SET data=(SELECT data FROM providerNodes LIMIT 1)");
  await expect(repo.getProxyPoolById("pool")).rejects.toMatchObject({ code: "ERR_GATEWAY_DB_STARTUP" });
  stop();
  await expect(start()).rejects.toMatchObject({ code: "ERR_GATEWAY_DB_STARTUP" });
});

it("switches to Transit over verified TLS, rejects replaying a local key and fails closed on outage", async () => {
  const cert = path.join(dir, "cert.pem"), tlsKey = path.join(dir, "test-key.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=localhost", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", tlsKey, "-out", cert], { stdio: "ignore" });
  const token = marker(), tokenFile = path.join(dir, "test-token");
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const requests = [], material = new Map();
  let down = false;
  const server = https.createServer({ cert: fs.readFileSync(cert), key: fs.readFileSync(tlsKey) }, async (req, res) => {
    requests.push(req.url);
    if (down || req.method !== "POST" || req.headers["x-vault-token"] !== token) return res.writeHead(403).end(token);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    let data;
    if (req.url === "/v1/transit/datakey/wrapped/test" && body.bits === 256) {
      const ciphertext = "vault:v1:" + randomBytes(64).toString("base64");
      material.set(ciphertext, randomBytes(32).toString("base64"));
      data = { ciphertext };
    } else if (req.url === "/v1/transit/decrypt/test" && material.has(body.ciphertext)) {
      data = { plaintext: material.get(body.ciphertext) };
    } else return res.writeHead(400).end();
    res.end(JSON.stringify({ data }));
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  try {
    legacy();
    await start();
    stop();
    vi.stubEnv("PROXYROUTE_PROVIDER_KEY_MODE", "vault");
    vi.stubEnv("PROXYROUTE_VAULT_ADDR", "https://127.0.0.1:" + server.address().port);
    vi.stubEnv("PROXYROUTE_VAULT_KEY", "test");
    vi.stubEnv("PROXYROUTE_VAULT_TOKEN_FILE", tokenFile);
    await expect(start()).rejects.toThrow(/Vault/);
    stop();
    vi.stubEnv("PROXYROUTE_PROVIDER_KEY_VERSION", "2");
    await expect(start()).rejects.toThrow(/Vault/); // untrusted TLS certificate
    expect(requests).toEqual([]);
    stop();
    vi.stubEnv("PROXYROUTE_VAULT_CA_FILE", cert);
    await start();
    expect(keyVersion()).toBe("2");
    expect(await repo.getProviderConnectionById("first")).toMatchObject(privateData);
    expect(fs.readdirSync(keys).sort()).toEqual(["v1.key", "v2.vault"]);
    expect(requests).toHaveLength(2);
    stop();
    fs.unlinkSync(keyFile);
    await start();
    expect(requests).toHaveLength(3);
    expect(await repo.getProviderConnectionById("first")).toMatchObject(privateData);
    stop();
    down = true;
    await expect(start()).rejects.toThrow(/^Vault Transit initialization failed;/);
    stop();
    vi.stubEnv("PROXYROUTE_PROVIDER_KEY_MODE", "local");
    await expect(start()).rejects.toThrow(/restore/i);
    expect(fs.readdirSync(keys)).toEqual(["v2.vault"]);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

it("exports only allowed metadata, without opening credential envelopes or accepting the report for restore", async () => {
  await start();
  const secret = marker();
  const node = await repo.createProviderNode({
    id: secret, name: secret, type: "openai-compatible", baseUrl: "https://example.invalid/" + secret,
  });
  const account = await repo.createProviderConnection({
    provider: node.id, authType: "apikey", name: secret, email: secret, ...privateData,
  });
  const gateway = await repo.createApiKey(secret, "fixture");
  await repo.createProxyPool({ name: secret, proxyUrl: "https://example.invalid/" + secret });
  await repo.updateSettings({ customPrompt: secret, oidcClientSecret: secret });
  await repo.createCombo({ name: secret, models: [secret] });
  // The report must work even when these envelopes cannot be decrypted.
  db.run("UPDATE providerConnections SET data='{}'");
  db.run("UPDATE providerNodes SET data='{}'");
  db.run("UPDATE proxyPools SET data='{}'");
  db.run("UPDATE apiKeys SET key_ciphertext='invalid'");
  const { POST } = await import("@/app/api/settings/database/route.js");
  const post = data => POST(new NextRequest("http://localhost/api/settings/database", {
    method: "POST", body: JSON.stringify({ action: "summary", password: process.env.INITIAL_PASSWORD, ...data }),
  }));
  expect((await post({ password: "wrong" })).status).toBe(401);
  const result = await post({});
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  const raw = await result.text();
  for (const marker of [secret, account.id, gateway.key, gateway.id, privateData.apiKey]) {
    expect(raw).not.toContain(marker);
  }
  const report = JSON.parse(raw);
  expect(report).toEqual({
    format: "proxyroute-configuration-summary-v1", schemaVersion: expect.any(Number),
    configurationOnly: true, restorable: false,
    counts: { gatewayKeys: 1, meteredKeys: 0, restrictedKeys: 0, combos: 1, proxyPools: 1 },
    providerNodes: [{ id: "custom-1", type: "openai-compatible" }],
    providerConnections: [{ provider: "custom-1", authType: "apikey", priority: 1, isActive: false, requiresCredentials: true }],
  });
  expect((await post({ action: "import", archive: report })).status).toBe(400);
  await expect(repo.importDb(report)).rejects.toThrow("Invalid database payload");
  expect(row(account.id).isActive).toBe(1);
  expect(db.all("SELECT result FROM auditLog WHERE action='db.summary' ORDER BY id")).toEqual([
    { result: "failure" }, { result: "success" },
  ]);
});

it("keeps local login, SSO, ingress and scheduler policy when restoring an older encrypted configuration", async () => {
  await start();
  const local = {
    password: marker(), requireLogin: true, requireApiKey: true, tunnelDashboardAccess: false,
    authMode: "both", oidcClientSecret: marker(), ssoAdminGroups: ["current"],
    resetCreditAutoUse: { enabled: false }, mitmSudoEncrypted: marker(),
  };
  const { sessionEpoch } = await repo.updateSettings({ ...local, customPrompt: "local" });
  const password = marker();
  const { openConfiguration, encryptConfiguration } = await import("@/lib/db/helpers/configurationBackup.js");
  const data = await openConfiguration(password, await repo.exportDb(password));
  for (const name of Object.keys(local)) expect(data.settings).not.toHaveProperty(name);
  data.settings = { password: marker(), requireLogin: false, requireApiKey: false, tunnelDashboardAccess: true,
    authMode: "password", ssoAdminGroups: ["old"], oidcClientSecret: marker(), resetCreditAutoUse: { enabled: true },
    mitmSudoEncrypted: marker(), customPrompt: "restored", sessionEpoch: 0 };
  await repo.importDb(await openConfiguration(password, await encryptConfiguration(password, data)));
  expect(await repo.getSettings()).toMatchObject({ ...local, sessionEpoch: sessionEpoch + 1, customPrompt: "restored" });
});

it("refuses inconsistent references in authenticated archives before changing settings or sessions", async () => {
  await start();
  const account = await repo.createProviderConnection({ provider: "fixture", authType: "apikey", ...privateData });
  await repo.createApiKey("fixture", "fixture", { allowedConnections: [account.id] });
  const password = marker();
  const { POST } = await import("@/app/api/settings/database/route.js");
  const { openConfiguration, encryptConfiguration } = await import("@/lib/db/helpers/configurationBackup.js");
  const data = await openConfiguration(password, await repo.exportDb(password));
  const current = await repo.updateSettings({ customPrompt: "retain" });
  const before = row(account.id).data;
  for (const change of [
    dump => { dump.providerConnections[0].providerSpecificData = { proxyPoolId: "missing" }; },
    dump => { dump.providerConnections[0].provider = "openai-compatible-missing"; },
    dump => { dump.apiKeys[0].connectionProviders[account.id] = "different"; },
    dump => { dump.combos = ["a", "b"].map(id => ({ id, name: "duplicate", models: [] })); },
  ]) {
    const dump = structuredClone(data);
    change(dump);
    const archive = await encryptConfiguration(password, dump);
    const response = await POST(new NextRequest("http://localhost/api/settings/database", {
      method: "POST", body: JSON.stringify({ action: "import", password: process.env.INITIAL_PASSWORD, backupPassword: password, archive }),
    }));
    expect(response.status).toBe(400);
    expect(row(account.id).data).toBe(before);
    expect(await repo.getSettings()).toMatchObject({ sessionEpoch: current.sessionEpoch, customPrompt: "retain" });
  }
});

it("never returns raw keys over HTTP, and rejects incorrect or altered archives before mutation", async () => {
  await start();
  const connection = await repo.createProviderConnection({ provider: "fixture", authType: "apikey", name: "test", ...privateData });
  const gateway = await repo.createApiKey("test", "fixture");
  const { POST } = await import("@/app/api/settings/database/route.js");
  const password = process.env.INITIAL_PASSWORD, backupPassword = marker();
  const post = data => POST(new NextRequest("http://localhost/api/settings/database", {
    method: "POST", body: JSON.stringify({ password, backupPassword, ...data }),
  }));
  await expect(repo.exportDb()).rejects.toThrow(/password/);
  expect((await post({ action: "export", password: "wrong" })).status).toBe(401);
  expect((await post({ action: "export", backupPassword: password })).status).toBe(400);
  const result = await post({ action: "export" });
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  const raw = await result.text();
  for (const secret of [gateway.key, ...JSON.stringify(privateData).match(/[0-9a-f]{48}/g)]) expect(raw).not.toContain(secret);
  const archive = JSON.parse(raw);
  const ciphertext = archive.ciphertext.slice(0, -8) + "AAAAAAAA";
  const before = row(connection.id).data;
  for (const bad of [{ archive, backupPassword: marker() }, { archive: { ...archive, ciphertext } }, { archive: { apiKeys: [] } }]) {
    expect((await post({ action: "import", ...bad })).status).toBe(400);
    expect(row(connection.id).data).toBe(before);
  }
  expect((await post({ action: "import", archive })).status).toBe(200);
  expect(row(connection.id).data).not.toBe(before);
  expect(await repo.getProviderConnectionById(connection.id)).toMatchObject(privateData);
  expect(await repo.validateApiKey(gateway.key)).toBe(true);
});
