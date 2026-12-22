import ingress from "../../public-ingress.cjs";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { adjustMaxTokens } from "open-sse/translator/formats/maxTokens.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { publicOutputPolicy, chatBodyLimit } from "@/sse/config/publicRequests.js";
import { BaseExecutor } from "open-sse/executors/base.js";
import { FORMATS } from "open-sse/translator/formats.js";
import { assertOutputLimit } from "open-sse/translator/concerns/compatibility.js";

const peer = "local-proxy-fixture";
function request(path, forwarded = true) {
  return new Request("http://localhost/api/v1/" + path, { headers: {
    "x-pr-peer-token": peer, ...(forwarded && { "x-pr-via-proxy": "1" }),
  } });
}
beforeEach(() => {
  vi.stubEnv("PROXYROUTE_PUBLIC_HOST", "api.example.com");
  vi.stubEnv("PROXYROUTE_PEER_TOKEN", peer);
});
afterEach(() => { ingress.activate(null); vi.unstubAllEnvs(); });
const configure = patch => ingress.activate({ ...ingress.unlimited, ...patch });

it("bounds public transport by default without capping output or ordinary requests", () => {
  const req = request("chat/completions");
  const body = { n: 2, max_tokens: 393216 };
  expect(publicOutputPolicy(req, body)).toEqual({});
  expect(publicOutputPolicy(req, {})).toEqual({});
  expect(chatBodyLimit(req)).toBe(64 * 1024 ** 2);
  expect(chatBodyLimit(request("chat/completions", false))).toBe(128 * 1024 ** 2);
  expect(ingress.publicTimeoutMs({})).toBe(4 * 3600 * 1000);
  expect(ingress.publicTimeoutMs({ PROXYROUTE_PUBLIC_TIMEOUT_SECONDS: "0" })).toBe(0);
  expect(ingress.validatePolicy(ingress.defaults)).toEqual(ingress.defaults);
  expect(ingress.missingProtections(ingress.defaults)).toEqual([]);
  expect(ingress.missingProtections(ingress.defaults, { PROXYROUTE_PUBLIC_TIMEOUT_SECONDS: "0" })).toEqual(["seconds"]);
  expect(ingress.missingProtections(ingress.unlimited)).toHaveLength(6);
});

it("admits a full burst of long streams from one client and keeps room for others", () => {
  const acquire = ingress.capacity();
  const open = ip => acquire(ip, ingress.defaults, 0);
  const streams = Array.from({ length: 32 }, () => open("192.0.2.1"));
  expect(streams.every(release => typeof release === "function")).toBe(true);
  expect(open("192.0.2.1")).toBeNull();
  for (const ip of ["192.0.2.2", "192.0.2.3", "192.0.2.4"])
    for (let i = 0; i < 32; i++) expect(open(ip)).toBeTypeOf("function");
  expect(open("192.0.2.5")).toBeNull();
  streams[0]();
  expect(open("192.0.2.5")).toBeTypeOf("function");
});

it("does not impose a cap or total deadline when limits are off", () => {
  configure({});
  const req = request("chat/completions");
  for (const body of [{}, { n: 2, max_tokens: 180000 }, { background: true }]) {
    const before = { ...body };
    expect(publicOutputPolicy(req, body)).toEqual({});
    expect(body).toEqual(before);
  }
  expect(chatBodyLimit(req)).toBe(128 * 1024 ** 2);
  expect(ingress.publicTimeoutMs({})).toBe(0);
  const unknown = getCapabilitiesForModel(null, "future-compatible-model", { requireDeclaredOutput: true });
  expect(adjustMaxTokens({ max_tokens: 180000 }, unknown.maxOutput)).toBe(180000);
  configure({ defaultOutput: 5000, seconds: 600 });
  const body = { n: 2 };
  expect(publicOutputPolicy(req, body)).toEqual({});
  expect(body.max_tokens).toBe(5000);
  expect(publicOutputPolicy(req, { max_tokens: 100000 })).toEqual({});
  expect(ingress.publicTimeoutMs({})).toBe(600000);
  expect(ingress.publicTimeoutMs({ PROXYROUTE_PUBLIC_TIMEOUT_SECONDS: "0" })).toBe(0);
  for (const patch of [{ enabled: 1 }, { seconds: -1 }, { rate: 1.5 }, { extra: 1 }, { maxOutput: 5, defaultOutput: 6 }])
    expect(() => configure(patch)).toThrow();
});

it.each(["rate", "ipRate"])("preserves %s refill across denied requests", field => {
  const acquire = ingress.capacity();
  const admit = now => acquire("192.0.2.1", { [field]: 1 }, now);
  admit(0)();
  admit(0)();
  for (let now = 100; now < 1000; now += 100) expect(admit(now)).toBeNull();
  expect(admit(1000)).toBeTypeOf("function");
  expect(admit(1000)).toBeNull();
});

it("applies optional capacity per IP and globally and releases once", () => {
  const acquire = ingress.capacity();
  const policy = { ipSlots: 1, slots: 2, ipRate: 1 };
  const first = acquire("192.0.2.1", policy, 0);
  expect(acquire("192.0.2.1", policy, 0)).toBeNull();
  const second = acquire("192.0.2.2", policy, 0);
  expect(acquire("192.0.2.3", policy, 0)).toBeNull();
  first(); first();
  const third = acquire("192.0.2.1", policy, 0);
  expect(acquire("192.0.2.3", policy, 0)).toBeNull();
  third(); second();
  expect(acquire("192.0.2.1", policy, 0)).toBeNull();
  expect(acquire("192.0.2.1", policy, 1000)).toBeTypeOf("function");
});

it.each([["chat/completions", "max_tokens"], ["responses", "max_output_tokens"], ["messages", "max_tokens"]])(
  "bounds %s output without inventing a reservation for a metered caller", (path, field) => {
    configure({ defaultOutput: 4096, maxOutput: 8192 });
    const req = request(path);
    const body = {};
    expect(publicOutputPolicy(req, body, true).error).toContain(field);
    expect(publicOutputPolicy(req, body).limit).toBe(4096);
    expect(body[field]).toBe(4096);
    expect(publicOutputPolicy(req, { [field]: 8192 }).limit).toBe(8192);
    for (const value of [0, -1, 0.5, "8", null, 8193]) {
      expect(publicOutputPolicy(req, { [field]: value }).error).toContain(field);
    }
  });

it("preserves smaller limits, rejects ambiguous caps, and leaves local traffic alone", () => {
  configure({ maxOutput: 8192, bodyMiB: 8 });
  const req = request("chat/completions");
  expect(publicOutputPolicy(req, { max_completion_tokens: 12 }).limit).toBe(12);
  expect(publicOutputPolicy(req, { max_tokens: 8, max_completion_tokens: 12 }).error).toBeTruthy();
  const local = request("chat/completions", false);
  expect(publicOutputPolicy(local, { max_tokens: 32000 })).toEqual({});
  expect(chatBodyLimit(req)).toBe(8 * 1024 ** 2);
  expect(chatBodyLimit(local)).toBe(128 * 1024 ** 2);
  vi.stubEnv("PROXYROUTE_CHAT_MAX_BODY_SIZE", "2mb");
  expect(chatBodyLimit(req)).toBe(2 * 1024 ** 2);
});

it("stops a final transport transform that drops the limit before network dispatch", async () => {
  const executor = new BaseExecutor("test", { baseUrl: "https://example.invalid" });
  executor.transformRequest = () => ({ messages: [] });
  const directFetch = vi.fn();
  await expect(executor.execute({ model: "test", credentials: {}, body: { max_tokens: 42 },
    publicOutputLimit: 42, publicFormat: FORMATS.OPENAI, directFetch })).rejects.toMatchObject({
    status: 400, code: "unsupported_feature", requestScoped: true,
  });
  expect(directFetch).not.toHaveBeenCalled();
  expect(() => assertOutputLimit({ max_output_tokens: 43 }, FORMATS.OPENAI_RESPONSES, 42)).toThrow();
  expect(() => assertOutputLimit({ generationConfig: { maxOutputTokens: 42 } }, FORMATS.GEMINI, 42)).not.toThrow();
});
