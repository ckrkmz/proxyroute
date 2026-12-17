import { expect, it, vi } from "vitest";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { createBroker } from "../../scripts/ops/credential-broker.mjs";
import { BaseExecutor } from "open-sse/executors/base.js";
import { brokerFetch, checkBroker, brokerModels } from "open-sse/utils/credentialBroker.js";

it("keeps bearer credentials behind a Unix socket with a fixed destination and model set", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pr-broker-"));
  const socket = join(dir, "test.sock");
  const node = { baseUrl: "https://fixture.invalid/v1", apiType: "chat" };
  const url = node.baseUrl + "/chat/completions";
  const config = { demo: { url, key: "fixture-only", models: ["allowed"] } };
  expect(() => createBroker({ demo: { ...config.demo, url: url.replace("https:", "http:") } })).toThrow();
  let status = 200;
  const upstream = vi.fn((target, options, callback) => new Writable({
    write(chunk, encoding, done) {
      const res = new PassThrough();
      res.statusCode = status;
      res.headers = { "content-type": "text/event-stream", "x-private": "fixture-only" };
      callback(res);
      res.end(status === 200 ? "data: [DONE]\n\n" : "fixture-only");
      done();
    },
  }));
  const service = createBroker(config, upstream);
  vi.stubEnv("PROXYROUTE_BROKER_SOCKET", socket);
  try {
    service.listen(socket);
    await once(service, "listening");
    const ref = "broker:demo";
    expect(await brokerModels(ref, node)).toEqual(["allowed"]);
    expect(await checkBroker(ref, node)).toEqual({ valid: true });
    expect((await brokerFetch(ref, url + "/other", "{}")).status).toBe(403);
    expect((await brokerFetch(ref, url, '{"model":"other"}')).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const executor = new BaseExecutor("openai-compatible-test", { baseUrl: node.baseUrl });
    const directFetch = vi.fn();
    const { response } = await executor.execute({ model: "allowed", body: { model: "allowed", stream: true },
      credentials: { apiKey: ref, providerSpecificData: node }, directFetch,
      providerOverrides: { headers: { authorization: "override", "x-unsafe": "ignored" } } });
    expect(await response.text()).toContain("[DONE]");
    expect(response.headers.has("x-private")).toBe(false);
    expect(directFetch).not.toHaveBeenCalled();
    const [target, { headers }] = upstream.mock.calls[0];
    expect(target).toBe(url);
    expect(headers.authorization).toBe("Bearer fixture-only");
    expect(headers["x-unsafe"]).toBeUndefined();
    status = 401;
    const error = await brokerFetch(ref, url, '{"model":"allowed"}');
    expect(error.status).toBe(401);
    expect(await error.text()).not.toContain("fixture-only");
    vi.stubEnv("PROXYROUTE_BROKER_SOCKET", "");
    await expect(brokerFetch(ref, url, "{}")).rejects.toThrow();
  } finally {
    vi.unstubAllEnvs();
    service.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
