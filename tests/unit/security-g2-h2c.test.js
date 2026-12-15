import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const http = require("node:http");
const originalCreate = http.createServer;
const serverPath = require.resolve("../../custom-server.js");

function upgrade(server, length, head = Buffer.alloc(0)) {
  const socket = Object.assign(new EventEmitter(), { destroy: vi.fn(), resume: vi.fn() });
  server.emit("upgrade", { headers: { upgrade: "h2c", "content-length": String(length) } }, socket, head);
  return socket;
}

describe("h2c pre-authentication limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv("PROXYROUTE_H2C_MAX_BODY_SIZE", undefined);
    vi.stubEnv("PROXYROUTE_PROXY_CLIENT_MAX_BODY_SIZE", "128mb");
    vi.stubEnv("PROXYROUTE_PEER_TOKEN", undefined);
    require(serverPath);
  });

  afterEach(() => {
    delete require.cache[serverPath];
    http.createServer = originalCreate;
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  it("caps h2c bodies at 1 MiB independent of the larger proxy cap", () => {
    const server = http.createServer(vi.fn());
    expect(upgrade(server, 1024 ** 2 + 1).destroy).toHaveBeenCalledOnce();
    expect(upgrade(server, 1024 ** 2).resume).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
  });

  it("honors the separate cap override", () => {
    vi.stubEnv("PROXYROUTE_H2C_MAX_BODY_SIZE", "2mb");
    const server = http.createServer(vi.fn());
    const larger = upgrade(server, 1024 ** 2 + 1);
    expect(larger.resume).toHaveBeenCalledOnce();
    expect(upgrade(server, 2 * 1024 ** 2 + 1).destroy).toHaveBeenCalledOnce();
    larger.emit("close");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("limits concurrent body buffering across servers and frees closed or expired slots", () => {
    const handler = vi.fn();
    const server = http.createServer(handler);
    const otherServer = http.createServer(handler);
    const pending = Array.from({ length: 16 }, (_, index) => upgrade(index % 2 ? server : otherServer, 4));
    expect(pending.every(socket => socket.resume.mock.calls.length === 1)).toBe(true);
    expect(upgrade(otherServer, 4).destroy).toHaveBeenCalledOnce();

    pending[0].emit("close");
    const replacement = upgrade(otherServer, 4);
    expect(replacement.resume).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
    expect(replacement.destroy).toHaveBeenCalledOnce();
    expect(handler).not.toHaveBeenCalled();
    const afterTimeout = upgrade(server, 4);
    expect(afterTimeout.resume).toHaveBeenCalledOnce();
    afterTimeout.emit("close");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("releases a slot after a complete body is handed to the request handler", async () => {
    const handler = vi.fn();
    const server = http.createServer(handler);
    const pending = Array.from({ length: 16 }, () => upgrade(server, 4));
    pending[0].emit("data", Buffer.from("body"));
    await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
    expect(handler.mock.calls[0][0].read().toString()).toBe("body");
    const replacement = upgrade(server, 4);
    expect(replacement.resume).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(30_000);
  });
});
