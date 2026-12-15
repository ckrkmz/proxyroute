import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const http = require("node:http");
const { resolveProxyBodyLimit } = require("../../startup-config.cjs");
const originalCreateServer = http.createServer;
const serverPath = require.resolve("../../custom-server.js");

describe("h2c body limits", () => {
  let server, handler;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PROXYROUTE_PROXY_CLIENT_MAX_BODY_SIZE", "4b");
    require(serverPath);
    handler = vi.fn();
    server = http.createServer(handler);
  });

  afterEach(() => {
    delete require.cache[serverPath];
    http.createServer = originalCreateServer;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function upgrade(headers, head = "") {
    const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), resume: vi.fn() });
    server.emit("upgrade", { headers: { upgrade: "h2c", ...headers } }, socket, Buffer.from(head));
    return socket;
  }

  it.each([
    [{ "content-length": "5" }, ""],
    [{ "content-length": "4" }, "12345"],
    [{ "transfer-encoding": "chunked" }, ""],
  ])("rejects an oversized or unsupported body before invoking the handler", (headers, head) => {
    const socket = upgrade(headers, head);
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(socket.resume).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("enforces the cap on data that arrives after the headers", () => {
    const socket = upgrade({ "content-length": "4" }, "1");
    socket.emit("data", Buffer.from("2345"));
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    expect(socket.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("enforces a fixed deadline and clears listeners on timeout and early close", () => {
    const slow = upgrade({ "content-length": "4" });
    vi.advanceTimersByTime(29_999);
    slow.emit("data", Buffer.from("123"));
    expect(slow.destroy).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(slow.destroy).toHaveBeenCalledOnce();
    expect(slow.eventNames()).toEqual([]);

    const closed = upgrade({ "content-length": "4" });
    closed.emit("close");
    expect(closed.eventNames()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    expect(handler).not.toHaveBeenCalled();
  });

  it.each([["2kb", 2048], ["1.5 MB", 1572864], ["1gb", 1024 ** 3], ["invalid", 128 * 1024 ** 2]])(
    "parses %s using the same cap as Next.js",
    (value, bytes) => expect(resolveProxyBodyLimit(value)).toBe(bytes),
  );
});
