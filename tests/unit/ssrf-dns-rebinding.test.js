/**
 * DNS rebinding: the guard must check the address the socket actually connects
 * to, not only the answer of an earlier, separate lookup.
 */
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from "vitest";
import http from "node:http";
import { Agent, fetch as undiciFetch } from "undici";

const { promiseLookup, callbackLookup } = vi.hoisted(() => ({
  promiseLookup: vi.fn(),
  callbackLookup: vi.fn(),
}));
vi.mock("node:dns", () => ({
  default: { promises: { lookup: promiseLookup }, lookup: callbackLookup },
  promises: { lookup: promiseLookup },
  lookup: callbackLookup,
}));

const { createGuardedLookup, fetchPublic, getPublicDispatcher, getReservedOnlyDispatcher, isBlockedAddress } =
  await import("../../src/shared/utils/ssrfGuard.js");

let server;
let port;
beforeAll(async () => {
  server = http.createServer((_req, res) => res.end("internal"));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = server.address().port;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  promiseLookup.mockReset();
  callbackLookup.mockReset();
});

const answer = (address, family = 4) => (_host, _opts, cb) => cb(null, [{ address, family }]);

describe("createGuardedLookup", () => {
  const run = (lookup, options = {}) => new Promise((resolve) => {
    lookup("h.example", options, (err, ...rest) => resolve({ err, rest }));
  });

  it("rejects when any answer is internal", async () => {
    const resolve = (_h, _o, cb) => cb(null, [{ address: "8.8.8.8", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const { err } = await run(createGuardedLookup(undefined, resolve));
    expect(err?.message).toMatch(/internal host/);
  });

  it("rejects IPv4-mapped IPv6 loopback answers", async () => {
    const { err } = await run(createGuardedLookup(undefined, answer("::ffff:7f00:1", 6)));
    expect(err?.message).toMatch(/internal host/);
  });

  it("rejects an empty answer and passes resolver errors through", async () => {
    expect((await run(createGuardedLookup(undefined, (_h, _o, cb) => cb(null, [])))).err?.message)
      .toMatch(/could not be resolved/);
    const boom = new Error("ENOTFOUND");
    expect((await run(createGuardedLookup(undefined, (_h, _o, cb) => cb(boom)))).err).toBe(boom);
  });

  it("returns public answers in single and all form", async () => {
    const single = await run(createGuardedLookup(undefined, answer("8.8.8.8")));
    expect(single).toEqual({ err: null, rest: ["8.8.8.8", 4] });
    const all = await run(createGuardedLookup(undefined, answer("8.8.8.8")), { all: true });
    expect(all).toEqual({ err: null, rest: [[{ address: "8.8.8.8", family: 4 }]] });
  });

  it("reserved-only mode allows private but not loopback", async () => {
    const check = (a) => isBlockedAddress(a, true);
    expect((await run(createGuardedLookup(check, answer("10.0.0.5")))).err).toBeNull();
    expect((await run(createGuardedLookup(check, answer("127.0.0.1")))).err?.message).toMatch(/internal host/);
    expect(getReservedOnlyDispatcher()).toBeInstanceOf(Agent);
  });
});

describe("connect-time pinning", () => {
  it("the socket uses the guarded lookup (control: an allow-all guard reaches the server)", async () => {
    const agent = new Agent({ connect: { lookup: createGuardedLookup(() => false, answer("127.0.0.1")) } });
    const res = await undiciFetch(`http://rebind.example:${port}/`, { dispatcher: agent });
    expect(await res.text()).toBe("internal");
    await agent.close();
  });

  it("fetchPublic blocks a name that rebinds to loopback after the pre-check", async () => {
    // Pre-check sees a public address; the connection-time lookup gets 127.0.0.1.
    promiseLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    callbackLookup.mockImplementation(answer("127.0.0.1"));
    const err = await fetchPublic(`http://rebind.example:${port}/`).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String(err.cause?.message || err.message)).toMatch(/internal host/);
  });

  it("fetchPublic connects when the connect-time answer is public", async () => {
    promiseLookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
    try {
      await fetchPublic("https://public.example/");
      expect(fetchSpy.mock.calls[0][1].dispatcher).toBe(getPublicDispatcher());
    } finally {
      fetchSpy.mockRestore();
    }
  });
});
