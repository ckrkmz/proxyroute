import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

function encrypt(key, bytes, aad) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(aad);
  return Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(key, bytes, aad) {
  if (bytes.length < 28) throw new Error("Incomplete sealed value");
  const cipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  cipher.setAAD(aad);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
}

const context = (purpose, version, identity) =>
  Buffer.from(JSON.stringify(["proxyroute", "AES-256-GCM", 1, purpose, version, ...identity]));

// Each record gets a fresh data key. The two independent nonces and tags
// precede/follow their respective ciphertexts; the wrapped key is always 60 bytes.
export function seal({ key, version }, identity, bytes) {
  const dek = randomBytes(32);
  try {
    const wrapped = encrypt(key, dek, context("wrap", version, identity));
    const encrypted = encrypt(dek, bytes, context("data", version, identity));
    return "v1:" + version + ":" + Buffer.concat([wrapped, encrypted]).toString("base64");
  } finally { dek.fill(0); }
}

export function unseal({ key, version }, identity, value) {
  const prefix = "v1:" + version + ":";
  if (typeof value !== "string" || !value.startsWith(prefix)) throw new Error("Unsupported sealed value");
  const bytes = Buffer.from(value.slice(prefix.length), "base64");
  if (bytes.length < 88 || prefix + bytes.toString("base64") !== value) throw new Error("Malformed sealed value");
  const dek = decrypt(key, bytes.subarray(0, 60), context("wrap", version, identity));
  try {
    return decrypt(dek, bytes.subarray(60), context("data", version, identity));
  } finally { dek.fill(0); }
}
