// Stock local provider address. Configured replacements use the outbound policy.
export const OLLAMA_LOCAL_DEFAULT_HOST = "http://localhost:11434";

export const LOCAL_PROVIDER_ORIGINS = Object.freeze({
  "ollama-local": OLLAMA_LOCAL_DEFAULT_HOST,
  "selfhosted-stt": "http://localhost:8080",
  "selfhosted-tts": "http://localhost:8880",
  searxng: "http://localhost:8888",
});
