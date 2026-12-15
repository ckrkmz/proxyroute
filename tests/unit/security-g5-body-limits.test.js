import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/observability/inferenceRoute.js", () => ({ inferenceRoute: (dispatch) => dispatch }));
vi.mock("open-sse/translator/index.js", async (original) => ({
  ...await original(), initTranslators: async () => {},
}));

import { handleChat } from "@/sse/handlers/chat.js";
import { handleEmbeddings } from "@/sse/handlers/embeddings.js";
import { handleFetch } from "@/sse/handlers/fetch.js";
import { handleImageGeneration } from "@/sse/handlers/imageGeneration.js";
import { handleSearch } from "@/sse/handlers/search.js";
import { handleSystemone } from "@/sse/handlers/systemone.js";
import { handleTts } from "@/sse/handlers/tts.js";
import { POST as countTokens } from "@/app/api/v1/messages/count_tokens/route.js";
import { POST as compact } from "@/app/api/v1/responses/compact/route.js";
import { POST as ollama } from "@/app/api/v1/api/chat/route.js";
import { POST as gemini } from "@/app/api/v1beta/models/[...path]/route.js";

const env = (name) => `PROXYROUTE_${name}_MAX_BODY_SIZE`;
const request = (body, headers = {}) => new Request("http://router.example.test/v1", {
  method: "POST", body, headers, duplex: "half",
});
async function expectOversized(response) {
  expect(response.status).toBe(413);
  expect(await response.json()).toMatchObject({ error: { message: "Body exceeds size limit" } });
}
afterEach(() => vi.unstubAllEnvs());

it.each([
  ["CHAT", handleChat], ["EMBEDDINGS", handleEmbeddings], ["FETCH", handleFetch], ["IMAGE", handleImageGeneration],
  ["SEARCH", handleSearch], ["SYSTEMONE", handleSystemone], ["TTS", handleTts], ["COUNT_TOKENS", countTokens],
  ["CHAT", compact], ["CHAT", ollama],
])("rejects streamed JSON over the %s cap without trusting Content-Length", async (name, handle) => {
  vi.stubEnv(env(name), "16");
  const encoder = new TextEncoder();
  const chunks = ['{"input":"', "éééééééé", '"}'];
  const stream = new ReadableStream({
    pull(controller) {
      if (chunks.length) controller.enqueue(encoder.encode(chunks.shift()));
      else controller.close();
    },
  });
  await expectOversized(await handle(request(stream, { "content-length": "12" })));
});

it("rejects an oversized declared body before reading the stream", async () => {
  vi.stubEnv(env("TTS"), "16b");
  const cancel = vi.fn();
  const stream = new ReadableStream({ cancel });
  await expectOversized(await handleTts(request(stream, { "content-length": "17" })));
  expect(cancel).toHaveBeenCalledOnce();
});

it("applies the speech limit to native Gemini TTS identified by the model", async () => {
  vi.stubEnv(env("TTS"), "16");
  await expectOversized(await gemini(request('{"contents":[{"parts":[{"text":"hello"}]}]}'), {
    params: Promise.resolve({ path: ["gemini-2.5-flash-preview-tts:generateContent"] }),
  }));
});
