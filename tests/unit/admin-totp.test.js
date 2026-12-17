import { expect, it } from "vitest";
import { totp, consumeFactor, setupFactor } from "@/lib/auth/adminTotp.js";

it("matches RFC 6238 at 59s and rejects reuse and stale steps", () => {
  // RFC 6238 Appendix B: Base32 encoding of the public SHA-1 test vector.
  const rfc6238Vector = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  expect(totp(rfc6238Vector, 1)).toBe("287082");
  const verified = consumeFactor({ secret: rfc6238Vector, recovery: [] }, "287082", 59000);
  expect(verified.last).toBe(1);
  expect(consumeFactor(verified, "287082", 60000)).toBeNull();
  expect(consumeFactor(verified, totp(rfc6238Vector, 0), 59000)).toBeNull();
});

it("requires a fresh authenticator for setup and consumes hashed recovery codes once", () => {
  const now = Date.now();
  const { secret, pending, codes } = setupFactor(now);
  expect(JSON.stringify(pending)).not.toContain(codes[0]);
  expect(consumeFactor(pending, codes[0], now)).toBeNull();
  const code = time => totp(secret, Math.floor(time / 30000));
  expect(consumeFactor(pending, code(pending.expires), pending.expires)).toBeNull();
  const active = consumeFactor(pending, code(now), now);
  const after = consumeFactor(active, codes[0]);
  expect(after.recovery).toHaveLength(7);
  expect(consumeFactor(after, codes[0])).toBeNull();
});
