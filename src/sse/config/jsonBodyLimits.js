import startupConfig from "../../../startup-config.cjs";

const MiB = 1024 ** 2;
const limits = {
  chat: ["CHAT", 128 * MiB],
  countTokens: ["COUNT_TOKENS", 128 * MiB],
  embeddings: ["EMBEDDINGS", 8 * MiB],
  fetch: ["FETCH", MiB],
  image: ["IMAGE", MiB],
  search: ["SEARCH", MiB],
  systemone: ["SYSTEMONE", MiB],
  tts: ["TTS", MiB],
};

export function jsonBodyLimit(route) {
  const [name, fallback] = limits[route];
  return startupConfig.parseBodyLimit(process.env[`PROXYROUTE_${name}_MAX_BODY_SIZE`], fallback);
}
