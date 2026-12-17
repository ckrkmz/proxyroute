import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { randomUUID } from "node:crypto";

function readPrivate(file) {
  if (!path.isAbsolute(file)) throw new Error();
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 16384 || stat.size === 0 || (stat.mode & 0o077)) throw new Error();
    return fs.readFileSync(fd, "utf8").trim();
  } finally {
    fs.closeSync(fd);
  }
}

// Keep Vault off the inference HTTP stack. No redirects, proxy settings,
// transparent retries or logging of authentication headers/response bodies.
async function transit(operation, payload) {
  const url = new URL(process.env.PROXYROUTE_VAULT_ADDR);
  const name = process.env.PROXYROUTE_VAULT_KEY;
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" ||
      url.search || url.hash || !name || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error();
  url.pathname = "/v1/transit/" + operation + "/" + name;
  const token = readPrivate(process.env.PROXYROUTE_VAULT_TOKEN_FILE);
  if (!token) throw new Error();
  const caFile = process.env.PROXYROUTE_VAULT_CA_FILE;
  const ca = caFile ? fs.readFileSync(caFile) : undefined;
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method: "POST", agent: false, ca, rejectUnauthorized: true, signal: AbortSignal.timeout(10000),
      headers: { "Content-Type": "application/json", "X-Vault-Token": token },
    }, async res => {
      try {
        if (res.statusCode !== 200) throw new Error();
        let body = "";
        for await (const chunk of res.setEncoding("utf8")) {
          body += chunk;
          if (body.length > 65536) throw new Error();
        }
        resolve(JSON.parse(body).data);
      } catch {
        res.destroy();
        reject(new Error());
      }
    });
    req.on("error", reject);
    req.end(JSON.stringify(payload));
  });
}

const valid = text => typeof text === "string" && /^vault:v[1-9][0-9]*:[a-zA-Z0-9+/]+=*$/.test(text);

// The Transit master never leaves Vault. A host stores only wrapped application
// keys; use atomic no-replace publication so concurrent initializers agree.
export async function vaultKey(dir, version, create = false) {
  try {
    if (!Number.isSafeInteger(version) || version < 1) throw new Error();
    const file = path.join(dir, "v" + version + ".vault");
    if (create && !fs.existsSync(file)) {
      const { ciphertext } = await transit("datakey/wrapped", { bits: 256 });
      if (!valid(ciphertext)) throw new Error();
      const tmp = file + "." + randomUUID();
      try {
        fs.writeFileSync(tmp, ciphertext, { flag: "wx", mode: 0o600, flush: true });
        try { fs.linkSync(tmp, file); } catch (e) { if (e.code !== "EEXIST") throw e; }
      } finally { fs.rmSync(tmp, { force: true }); }
      const fd = fs.openSync(dir, "r");
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    }
    const ciphertext = readPrivate(file);
    if (!valid(ciphertext)) throw new Error();
    const { plaintext } = await transit("decrypt", { ciphertext });
    const key = Buffer.from(plaintext, "base64");
    if (key.length !== 32 || key.toString("base64") !== plaintext) throw new Error();
    return { version, key, vault: true };
  } catch {
    throw new Error("Vault Transit unavailable or invalid; check TLS, agent token, policy and wrapped key file");
  }
}
