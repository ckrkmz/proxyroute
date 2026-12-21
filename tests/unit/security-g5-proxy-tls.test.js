import dns from "node:dns";
import { Duplex } from "node:stream";
import tls from "node:tls";
import { Pool } from "undici";
import { afterEach, expect, it, vi } from "vitest";
import { proxyAwareFetch, resetDirectDispatchersForTests } from "open-sse/utils/proxyFetch.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetDirectDispatchersForTests();
});

it("uses the validated CONNECT address but keeps TLS and HTTP bound to the origin in Undici", async () => {
  const origin = "provider.example.test";
  const address = "93.184.216.34";
  const writes = [];
  const socket = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      writes.push(chunk.toString());
      this.push(Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK"));
      callback();
    },
  });
  socket.setKeepAlive = socket.setNoDelay = socket.ref = socket.unref = () => socket;
  socket.alpnProtocol = "http/1.1";
  vi.stubEnv("NO_PROXY", "*");
  vi.stubEnv("PROXYROUTE_PRIVATE_PROVIDER_ORIGINS", undefined);
  vi.spyOn(dns.promises, "lookup").mockResolvedValue([{ address, family: 4 }]);
  const connect = vi.spyOn(Pool.prototype, "connect").mockResolvedValue({ socket, statusCode: 200 });
  const handshake = vi.spyOn(tls, "connect").mockImplementation((options) => {
    if (options.socket !== socket) throw new Error("Expected the in-memory proxy tunnel");
    process.nextTick(() => socket.emit("secureConnect"));
    return socket;
  });

  try {
    const result = await proxyAwareFetch(`https://${origin}/v1/models`, { singleAttempt: true }, {
      guardProviderUrl: true, enabled: true, url: "https://proxy.example.test:8888", strictProxy: true,
    });
    expect(await result.text()).toBe("OK");
    expect(connect).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: `${address}:443`, headers: expect.objectContaining({ host: `${address}:443` }),
    }));
    expect(handshake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ servername: origin, host: origin, rejectUnauthorized: true }));
    expect(writes.join("")).toContain(`\r\nhost: ${origin}\r\n`);
  } finally {
    socket.destroy();
  }
});
