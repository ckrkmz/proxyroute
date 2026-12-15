const NON_CHAT_ID = /embed|tts|whisper|transcri|moderation|dall-e|image|realtime|audio|speech|rerank/i;
const CHAT_TYPES = new Set([
  "model", "llm", "chat", "chat_completion", "chat_completions", "completion", "completions",
  "conversational", "text", "text_completion", "text_generation", "text_to_text",
  "language", "language_model", "image_to_text", "imagetotext",
]);

function isChat(model) {
  if (model.isChat === false || model.supports_chat === false || model.capabilities?.chat === false) return false;
  for (const type of [model.kind, model.type, model.model_type, model.media_type, model.capabilities?.type]) {
    if (typeof type === "string" && type.trim()
        && !CHAT_TYPES.has(type.trim().toLowerCase().replace(/[-. ]/g, "_"))) return false;
  }
  // Google reports supported methods, and aggregators report output modalities.
  // Image or audio *input* does not make a model ineligible for chat.
  const methods = model.supportedGenerationMethods;
  if (Array.isArray(methods) && !methods.includes("generateContent")) return false;
  const outputs = model.architecture?.output_modalities ?? model.modalities?.output
    ?? model.output_modalities ?? model.outputModalities;
  if (Array.isArray(outputs) && outputs.length && !outputs.includes("text")) return false;
  const modality = model.architecture?.modality;
  if (!outputs && typeof modality === "string" && modality.includes("->")
      && !modality.split("->")[1].split("+").includes("text")) return false;
  // Ollama capabilities are a list of tasks, rather than an object.
  if (Array.isArray(model.capabilities) && model.capabilities.includes("embedding")
      && !model.capabilities.includes("completion")) return false;
  return true;
}

function modelId(provider, model) {
  const raw = model?.id ?? model?.slug ?? model?.model
    ?? (["gemini", "ollama", "ollama-local"].includes(provider) ? model?.name : undefined);
  if (typeof raw !== "string" || /[\p{Cc}\p{Cf}]/u.test(raw)) return null;
  const id = raw.trim();
  if (!id || id.length > 200 || /\s/.test(id) || NON_CHAT_ID.test(id)) return null;

  // These catalogs include routing/resource prefixes that are absent from
  // the corresponding registry IDs and from requests sent to the upstream.
  const prefix = provider === "gemini" || provider === "gemini-cli" ? "models/"
    : ["qoder", "qoder-cn", "nous"].includes(provider) ? `${provider}/` : null;
  return prefix && id.startsWith(prefix) ? id.slice(prefix.length) || null : id;
}

export function diffDiscoveryModels({
  provider, liveModels, registryModels = [], customModels = [], disabledIds = [], seenIds = [],
}) {
  const excluded = new Set([...disabledIds, ...seenIds]);
  for (const model of registryModels) {
    excluded.add(model.id);
    if (model.upstreamModelId) excluded.add(model.upstreamModelId);
  }
  for (const model of customModels) {
    excluded.add(model.id);
    if (model.upstreamModelId) excluded.add(model.upstreamModelId);
  }

  const additions = [];
  for (const row of liveModels) {
    const model = typeof row === "string" ? { id: row } : row;
    const id = modelId(provider, model);
    if (!id || excluded.has(id) || !isChat(model)) continue;
    const label = model.displayName ?? model.display_name ?? model.name;
    const name = typeof label === "string" ? label.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 120).trimEnd() : "";
    additions.push({ id, name: name || id.slice(0, 120) });
    excluded.add(id);
  }
  return additions;
}
