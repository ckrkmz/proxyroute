import { createHmac, createHash, randomBytes, timingSafeEqual } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function encode(bytes) {
  const bits = [...bytes].map(b => b.toString(2).padStart(8, "0")).join("");
  return bits.match(/.{5}/g).map(part => alphabet[parseInt(part, 2)]).join("");
}
function decode(secret) {
  if (!/^[A-Z2-7]{32}$/.test(secret)) throw new Error("Invalid authenticator configuration");
  return Buffer.from([...secret].map(c => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("").match(/.{8}/g).map(part => parseInt(part, 2)));
}
const hash = value => createHash("sha256").update(value).digest("hex");
export function setupFactor(now = Date.now()) {
  const secret = encode(randomBytes(20));
  const codes = Array.from({ length: 8 }, () => randomBytes(12).toString("hex"));
  return { secret, codes, pending: { secret, recovery: codes.map(hash), expires: now + 600000 } };
}

export function totp(secret, counter) {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64BE(BigInt(counter));
  const mac = createHmac("sha1", decode(secret)).update(bytes).digest();
  return String((mac.readUInt32BE(mac[19] & 15) & 0x7fffffff) % 1000000).padStart(6, "0");
}

// Called inside the settings transaction. Only commit if the step/code is unused.
export function consumeFactor(factor, input, now = Date.now()) {
  if (!factor || typeof input !== "string" || input.length > 64) return null;
  const value = input.trim().toLowerCase();
  if (/^[a-f0-9]{24}$/.test(value) && !factor.expires) {
    const digest = hash(value);
    if (!factor.recovery.includes(digest)) return null;
    return { ...factor, recovery: factor.recovery.filter(item => item !== digest) };
  }
  if (!/^\d{6}$/.test(value) || factor.expires <= now) return null;
  const step = Math.floor(now / 30000);
  for (const counter of [step, step - 1, step + 1]) {
    if (counter <= (factor.last ?? -1)) continue;
    if (timingSafeEqual(Buffer.from(value), Buffer.from(totp(factor.secret, counter)))) {
      return { secret: factor.secret, recovery: factor.recovery, last: counter };
    }
  }
  return null;
}
