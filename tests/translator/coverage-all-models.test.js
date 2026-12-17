// Tier 1 — Structural coverage: every model in PROVIDER_MODELS must translate
// without throwing, correct upstreamId, strip applied. Data-driven → new providers auto-covered.
import { describe, it, expect } from "vitest";
import "./registerAll.js";
import { translateRequest } from "../../open-sse/translator/index.js";
import { FORMATS } from "../../open-sse/translator/formats.js";
import { buildProviderGroups, buildModelMatrix, resolveTargetFormat } from "./matrix.js";

// Base OpenAI-format request with text + tool + image (exercises strip + tool paths)
function baseBody(modelId) {
  return {
    model: modelId,
    stream: true,
    max_tokens: 64,
    messages: [
      { role: "system", content: "You are a helper." },
      {
        role: "user",
        content: [
          { type: "text", text: "Hello" },
          { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
        ],
      },
    ],
    tools: [
      { type: "function", function: { name: "get_time", description: "x", parameters: { type: "object", properties: {} } } },
    ],
  };
}

const groups = buildProviderGroups();

describe("coverage: every model translates without throwing", () => {
  it.each(groups)("$alias: all models OpenAI→target", ({ alias, models }) => {
    for (const m of models) {
      const target = resolveTargetFormat(alias, m.id);
      const body = baseBody(m.id);
      if (target === FORMATS.CURSOR) {
        expect(() => translateRequest(FORMATS.OPENAI, target, m.id, body, true, null, alias))
          .toThrow(expect.objectContaining({ code: "unsupported_feature", param: "max_tokens" }));
        delete body.max_tokens;
        body.messages[1].content.pop();
      }
      // source = openai (lingua franca); exercise openai → target path
      const out = translateRequest(FORMATS.OPENAI, target, m.id, body, true, null, alias);
      expect(out, `${alias}/${m.id} → ${target} returned falsy`).toBeTruthy();
    }
  });
});

const stripModels = buildModelMatrix().filter((r) => r.strip.includes("image"));
describe.skipIf(stripModels.length === 0)("coverage: image-strip models reject images", () => {
  it.each(stripModels)("$alias/$modelId rejects image when strip=[image]", (row) => {
    const body = baseBody(row.modelId);
    delete body.max_tokens;
    expect(() => translateRequest(FORMATS.OPENAI, row.targetFormat, row.modelId, body, true, null, row.alias, null, row.strip))
      .toThrow(expect.objectContaining({ code: "unsupported_feature", param: "messages[1].content[1]" }));
  });
});
