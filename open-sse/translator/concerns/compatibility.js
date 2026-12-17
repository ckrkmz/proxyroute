import { FORMATS } from "../formats.js";

export class UnsupportedFeature extends Error {
  constructor(param, reason) {
    super(`${param}: ${reason}`);
    this.status = 400;
    this.code = "unsupported_feature";
    this.param = param;
    this.requestScoped = true;
  }

  response() {
    const { code, param, message } = this;
    return Response.json({ error: { type: "invalid_request_error", code, param, message } }, { status: 400 });
  }
}

const inlineOnly = new Set([
  FORMATS.KIRO, FORMATS.GEMINI, FORMATS.GEMINI_CLI, FORMATS.VERTEX,
  FORMATS.ANTIGRAVITY, FORMATS.OLLAMA, FORMATS.COMMANDCODE,
]);
const responses = new Set([FORMATS.OPENAI_RESPONSES, FORMATS.OPENAI_RESPONSE, FORMATS.CODEX]);

// Recheck the serialized payload after provider-specific parameter filtering.
export function assertOutputLimit(body, format, limit) {
  let value;
  if (format === FORMATS.OPENAI) value = body.max_completion_tokens ?? body.max_tokens;
  else if (format === FORMATS.CLAUDE) value = body.max_tokens;
  else if (responses.has(format)) value = body.max_output_tokens;
  else if (format === FORMATS.GEMINI) value = body.generationConfig?.maxOutputTokens;
  if (!Number.isSafeInteger(value) || value < 1 || value > limit ||
      [body.n, body.best_of, body.generationConfig?.candidateCount].some(n => n != null && n !== 1)) {
    throw new UnsupportedFeature("max_tokens", "this transport cannot preserve the public output limit");
  }
}

// Check the original fields before normalization can discard them. Never include
// request values (e.g. signed image URLs) in a diagnostic.
export function checkCompatibility(body, target, strip = [], caps = {}) {
  const choice = body.tool_choice;
  if (choice && choice !== "auto" && choice.type !== "auto" &&
      [FORMATS.CURSOR, FORMATS.KIRO, FORMATS.ANTIGRAVITY].includes(target)) {
    throw new UnsupportedFeature("tool_choice", "this transport cannot enforce tool selection");
  }
  if (target === FORMATS.CURSOR) {
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"]) {
      if (body[key] != null) throw new UnsupportedFeature(key, "Cursor cannot enforce an output token limit");
    }
    if (body.generationConfig?.maxOutputTokens != null) {
      throw new UnsupportedFeature("generationConfig.maxOutputTokens", "Cursor cannot enforce an output token limit");
    }
  }

  const noImages = caps.vision === false || strip.includes("image") || target === FORMATS.CURSOR;
  function checkBlock(block, path) {
    if (!block || typeof block !== "object") return;
    const { type, source, inlineData, fileData } = block;
    const mime = inlineData?.mimeType || fileData?.mimeType || "";
    if (type === "redacted_thinking" && target !== FORMATS.CLAUDE) {
      throw new UnsupportedFeature(path, "opaque Claude thinking requires Claude Messages");
    }
    if (type === "input_image" && block.file_id && !block.image_url && !responses.has(target)) {
      throw new UnsupportedFeature(path + ".file_id", "provide image_url instead of a Responses file ID");
    }
    if (["image", "image_url", "input_image"].includes(type) || /^image\//.test(mime)) {
      if (noImages) throw new UnsupportedFeature(path, "this model or transport does not accept images");
      const url = source?.url ?? block.image_url?.url ?? block.image_url ?? fileData?.fileUri;
      if (inlineOnly.has(target) && /^https?:/i.test(url)) {
        throw new UnsupportedFeature(path, "send an inline base64 image; remote images are not fetched");
      }
    }
    if (type === "input_audio" || type === "audio_url" || /^audio\//.test(mime)) {
      if (caps.audioInput === false || strip.includes("audio") ||
          (["input_audio", "audio_url"].includes(type) && target !== FORMATS.OPENAI)) {
        throw new UnsupportedFeature(path, "this model or transport does not accept this audio format");
      }
    }
    if (caps.pdf === false && (["document", "file", "input_file"].includes(type) || mime === "application/pdf")) {
      throw new UnsupportedFeature(path, "this model does not accept documents");
    }
    if (type === "tool_result") checkParts(block.content, path + ".content");
  }

  function checkParts(parts, path) {
    if (Array.isArray(parts)) parts.forEach((part, i) => checkBlock(part, path + "[" + i + "]"));
    else checkBlock(parts, path);
  }
  for (const [key, turns] of [["messages", body.messages], ["input", body.input],
    ["contents", body.contents], ["request.contents", body.request?.contents]]) {
    if (!Array.isArray(turns)) continue;
    turns.forEach((turn, i) => {
      const path = key + "[" + i + "]";
      checkParts(turn?.content, path + ".content");
      checkParts(turn?.parts, path + ".parts");
      if (noImages && turn?.images?.length) throw new UnsupportedFeature(path + ".images", "images are unsupported");
    });
  }
}
