// A Responses-API client routed with stream:false to a Claude- or Gemini-format
// provider must get a Responses body (object:"response"), not the intermediate
// chat.completion, exactly as it does behind a Chat Completions provider.
import { describe, it, expect } from "vitest";
import { translateNonStreamingResponse } from "../../open-sse/handlers/chatCore/nonStreamingHandler.js";
import { FORMATS } from "../../open-sse/translator/formats.js";

const claude = {
  id: "m1", type: "message", model: "c", stop_reason: "tool_use",
  content: [{ type: "text", text: "hi" }, { type: "tool_use", id: "tu1", name: "lookup", input: { q: "x" } }],
  usage: { input_tokens: 3, output_tokens: 2 },
};
const gemini = {
  candidates: [{ content: { parts: [{ text: "hi" }, { functionCall: { name: "lookup", args: { q: "x" } } }] }, finishReason: "STOP" }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
};

describe("non-stream Responses client behind a non-OpenAI provider", () => {
  it.each([["claude", FORMATS.CLAUDE, claude], ["gemini", FORMATS.GEMINI, gemini]])("%s", (_l, target, body) => {
    const out = translateNonStreamingResponse(structuredClone(body), target, FORMATS.OPENAI_RESPONSES);
    expect(out.object).toBe("response");
    expect(out.choices).toBeUndefined();
    const message = out.output.find((i) => i.type === "message");
    expect(message.content[0].text).toBe("hi");
    const call = out.output.find((i) => i.type === "function_call");
    expect(call.name).toBe("lookup");
    expect(JSON.parse(call.arguments)).toEqual({ q: "x" });
    expect(out.usage).toMatchObject({ input_tokens: 3, output_tokens: 2 });
  });

  it("gives a Claude client a Claude message behind a Gemini provider", () => {
    const out = translateNonStreamingResponse(structuredClone(gemini), FORMATS.GEMINI, FORMATS.CLAUDE);
    expect(out.type).toBe("message");
    expect(out.content.find((b) => b.type === "tool_use")).toMatchObject({ name: "lookup", input: { q: "x" } });
  });

  it("still returns chat.completion to a Chat client", () => {
    const out = translateNonStreamingResponse(structuredClone(claude), FORMATS.CLAUDE, FORMATS.OPENAI);
    expect(out.object).toBe("chat.completion");
  });
});
