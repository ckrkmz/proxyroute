// A stream that ends early (client disconnect, stall abort, upstream reset) never
// reaches flush(). Usage and the request detail must still be finalized from the
// partial content, or the request stays "in progress" with no tokens recorded.
import { describe, it, expect, vi } from "vitest";

vi.mock("@/lib/usageDb.js", () => ({ appendRequestLog: vi.fn(() => Promise.resolve()), saveRequestUsage: vi.fn() }));
vi.mock("../../open-sse/utils/usageTracking.js", async (orig) => ({ ...(await orig()), logUsage: vi.fn() }));

const { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } = await import("../../open-sse/utils/stream.js");
const { FORMATS } = await import("../../open-sse/translator/formats.js");

const chunk = 'data: {"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hello there"}}]}\n\n';
const body = { messages: [{ role: "user", content: "hi" }] };

const cases = [
  ["passthrough", (cb) => createPassthroughStreamWithLogger("openai", null, "m", "c", body, cb, null, null)],
  ["openai -> claude", (cb) => createSSETransformStreamWithLogger(FORMATS.OPENAI, FORMATS.CLAUDE, "openai", null, null, "m", "c", body, cb, null, null, null)],
];

describe("partial stream finalize", () => {
  for (const [label, make] of cases) {
    it(`${label}: client cancel records the partial content`, async () => {
      const onComplete = vi.fn();
      let up;
      const source = new ReadableStream({ start(c) { up = c; } });
      const reader = source.pipeThrough(make(onComplete)).getReader();
      up.enqueue(new TextEncoder().encode(chunk));
      await reader.read();
      await reader.cancel("client_closed");
      expect(onComplete).toHaveBeenCalledTimes(1);
      const [content, usage] = onComplete.mock.calls[0];
      expect(content.content).toBe("Hello there");
      expect(usage?.completion_tokens ?? usage?.output_tokens).toBeGreaterThan(0);
    });

    it(`${label}: upstream error records the partial content once`, async () => {
      const onComplete = vi.fn();
      let up;
      const source = new ReadableStream({ start(c) { up = c; } });
      const reader = source.pipeThrough(make(onComplete)).getReader();
      up.enqueue(new TextEncoder().encode(chunk));
      await reader.read();
      up.error(new Error("stream stall timeout"));
      await reader.read().catch(() => {});
      await new Promise((r) => setTimeout(r, 10));
      expect(onComplete).toHaveBeenCalledTimes(1);
      expect(onComplete.mock.calls[0][0].content).toBe("Hello there");
    });
  }
});
