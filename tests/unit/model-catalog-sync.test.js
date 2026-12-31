import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FETCH_TIMEOUT_MS, SOURCE_URLS, coverageLoss, fetchSource, safeEtag, validProviders, withoutProvenance,
} from "@/lib/modelCatalog/sources.js";

let fetchMock;

beforeEach(() => {
  fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("bounded price downloads", () => {
  it("sends minimal headers to fixed endpoints, including the current source's ETag", async () => {
    fetchMock.mockImplementation(async () => Response.json({ fixture: true }, { headers: { etag: '"next"' } }));
    for (const [source, url] of Object.entries(SOURCE_URLS)) {
      const result = await fetchSource(source, '"old"');
      expect(result).toMatchObject({ raw: { fixture: true }, etag: '"next"', contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(fetchMock).toHaveBeenLastCalledWith(url, {
        headers: { accept: "application/json", "if-none-match": '"old"' },
        redirect: "error", credentials: "omit", cache: "no-store", signal: expect.any(AbortSignal), strictTls: true,
      });
    }
    expect(safeEtag("private\r\nheader")).toBeNull();
    await expect(fetchSource("https://outside.invalid")).rejects.toMatchObject({ code: "invalid-data" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("rejects unexpected 304, redirects, oversized bodies, and invalid JSON", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://outside.invalid" } }))
      .mockResolvedValueOnce(new Response("{}", { headers: { "content-length": String(33 * 1024 * 1024) } }))
      .mockResolvedValueOnce(new Response("private body"));
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "http", status: 304 });
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "http", status: 302 });
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "invalid-data" });
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "parse", message: "parse" });
  });

  it("bounds streamed bodies without a declared length", async () => {
    const stream = new ReadableStream({
      pull(controller) { controller.enqueue(new Uint8Array(1024 * 1024)); },
    });
    fetchMock.mockResolvedValue(new Response(stream));
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "invalid-data" });
  });

  it("rejects mismatched validators and invalid UTF-8 rather than substituting model ID characters", async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 304, headers: { etag: '"other"' } }))
      .mockResolvedValueOnce(new Response(Uint8Array.of(123, 34, 255, 34, 58, 48, 125)));
    await expect(fetchSource("litellm", '"current"')).rejects.toMatchObject({ code: "validation" });
    await expect(fetchSource("models.dev")).rejects.toMatchObject({ code: "parse" });
  });

  it("times out even when the body stalls after headers", async () => {
    vi.useFakeTimers();
    const stream = new ReadableStream({ pull: () => new Promise(() => {}) });
    fetchMock.mockResolvedValue(new Response(stream));
    const assertion = expect(fetchSource("litellm")).rejects.toMatchObject({ code: "timeout" });
    await vi.advanceTimersByTimeAsync(FETCH_TIMEOUT_MS);
    await assertion;
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });
});

it("validates base, contextual and service schedules before publication and removes DB provenance", () => {
  const good = { input: 1, output: 4, cached: 0.2 };
  const table = { openai: { "gpt-fixture": { ...good, version: "12", validFrom: "2026-01-01", validTo: null } } };
  expect(validProviders(table)).toBe(true);
  expect(withoutProvenance(table)).toEqual({ openai: { "gpt-fixture": good } });
  expect(validProviders({ openai: { "gpt-fixture": { ...good, tiers: [{ above: 10, input: -1 }] } } })).toBe(false);
  expect(validProviders({ openai: { "gpt-fixture": { ...good, serviceTiers: { priority: { output: 0 } } } } })).toBe(false);
  expect(coverageLoss(table, { openai: { "gpt-fixture": { input: 1, output: 4 } } }))
    .toEqual({ missing: 0, incomplete: 1, bulk: true });
});
