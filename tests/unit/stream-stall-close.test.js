// A Codex upstream that sends headers + a first event and then goes silent must
// still end the client-facing stream once the stall watchdog fires, for every
// client format the Codex path serves.
import { describe, it, expect, afterAll } from "vitest";
import http from "node:http";
import { createStreamController, pipeWithDisconnect } from "../../open-sse/utils/streamHandler.js";
import { createSSETransformStreamWithLogger, createPassthroughStreamWithLogger } from "../../open-sse/utils/stream.js";
import { buildAbortedResponsesTerminalBytes } from "../../open-sse/utils/responsesStreamHelpers.js";
import { buildStreamErrorBytes } from "../../open-sse/utils/streamHelpers.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const servers = [];
async function stallingUpstream() {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: response.created\ndata: {"type":"response.created","response":{"id":"r1","status":"in_progress"}}\n\n');
    res.write('event: response.output_text.delta\ndata: {"type":"response.output_text.delta","item_id":"m1","output_index":0,"content_index":0,"delta":"Hel"}\n\n');
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  servers.push(srv);
  return `http://127.0.0.1:${srv.address().port}/`;
}
afterAll(() => servers.forEach((s) => { s.closeAllConnections(); s.close(); }));

async function drain(stream, ms = 3000) {
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let text = "";
  const done = (async () => {
    while (true) {
      const { done: d, value } = await reader.read();
      if (d) return "closed";
      text += dec.decode(value, { stream: true });
    }
  })().catch((e) => `errored: ${e.message}`);
  const outcome = await Promise.race([done, new Promise((r) => setTimeout(() => r("hung"), ms))]);
  return { outcome, text };
}

const cases = [
  ["responses passthrough", () => createPassthroughStreamWithLogger("codex", null, "m", "c", {}, null, null, null), buildAbortedResponsesTerminalBytes],
  ["chat client", () => createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI, "codex", null, null, "m", "c", {}, null, null, null, null), (m) => buildStreamErrorBytes(504, m, FORMATS.OPENAI)],
  ["claude client", () => createSSETransformStreamWithLogger(FORMATS.OPENAI_RESPONSES, FORMATS.CLAUDE, "codex", null, null, "m", "c", {}, null, null, null, null), (m) => buildStreamErrorBytes(504, m, FORMATS.CLAUDE)],
];

describe("stream stall closes the client stream", () => {
  for (const [label, makeTransform, terminal] of cases) {
    it(label, async () => {
      const url = await stallingUpstream();
      const ctrl = createStreamController({ log: null, provider: "codex", model: "m" });
      const resp = await fetch(url, { method: "POST", body: "{}", signal: ctrl.signal });
      const out = pipeWithDisconnect(resp, makeTransform(), ctrl, terminal, 200);
      const { outcome, text } = await drain(out);
      expect(outcome).toBe("closed");
      expect(text).toMatch(/stream stall timeout|response\.failed|error/);
    });
  }
});
