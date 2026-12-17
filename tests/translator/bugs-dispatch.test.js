import { describe, expect, it, vi } from "vitest";
import "./registerAll.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { handleChatCore } from "../../open-sse/handlers/chatCore.js";
import { translateRequest } from "../../open-sse/translator/index.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/executors/index.js", () => ({ getExecutor: () => ({ execute }) }));
vi.mock("../../open-sse/utils/requestLogger.js", () => ({ createRequestLogger: async () => ({}) }));

const turn = block => ({ messages: [{ role: "user", content: [block] }] });
const image = turn({ type: "image_url", image_url: { url: "https://example.invalid/private" } });
describe("reject unrepresentable inputs before provider dispatch", () => {
  it.each([
    ["cursor", FORMATS.OPENAI, image, "messages[0].content[0]"],
    ["cursor", FORMATS.OPENAI, { max_tokens: 25, messages: [{ role: "user", content: "hi" }] }, "max_tokens"],
    ["kiro", FORMATS.OPENAI, image, "messages[0].content[0]"],
    ["claude", FORMATS.OPENAI, turn({ type: "input_audio", input_audio: { format: "wav", data: "AAAA" } }), "messages[0].content[0]"],
    ["openai", FORMATS.CLAUDE, { messages: [{ role: "assistant", content: [{ type: "redacted_thinking", data: "private" }] }] }, "messages[0].content[0]"],
    ["openai", FORMATS.OPENAI_RESPONSES, { input: [{ role: "user", content: [{ type: "input_image", file_id: "private" }] }] }, "input[0].content[0].file_id"],
  ])("%s from %s (%#)", async (provider, sourceFormatOverride, body, param) => {
    const before = structuredClone(body);
    const result = await handleChatCore({ body, modelInfo: { provider, model: "test-model" }, credentials: {}, sourceFormatOverride });
    expect(result).toMatchObject({ status: 400, requestScoped: true, success: false });
    const json = await result.response.json();
    expect(json.error).toMatchObject({ code: "unsupported_feature", param });
    expect(json.error.message).not.toContain("private");
    expect(body).toEqual(before);
    expect(execute).not.toHaveBeenCalled();
  });

  it("preserves opaque blocks on native Claude without generating a signature", () => {
    const opaque = { type: "redacted_thinking", data: "opaque" };
    const original = { messages: [
      { role: "assistant", content: [opaque, { type: "text", text: "done" }] },
      { role: "user", content: "continue" },
    ] };
    const before = structuredClone(original);
    const out = translateRequest(FORMATS.CLAUDE, FORMATS.CLAUDE, "claude", original, true, null, "claude");
    expect(out.messages[0].content[0]).toEqual(opaque);
    expect(original).toEqual(before);
  });
});
