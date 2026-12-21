export const BROKER_REFERENCE = /^broker:[a-zA-Z0-9_-]{1,64}$/;
export const BROKER_REFERENCE_PREFIX = /^\s*broker:/i;
export const BROKER_PROVIDER_TYPE = /^(openai|anthropic)-compatible(?:-|$)/;
export const BROKER_MODEL_LOOKUP_TIMEOUT_MS = 5000;
// These suffixes are also part of the standalone sidecar's wire contract.
export const BROKER_API_PATHS = Object.freeze({ chat: "/chat/completions", responses: "/responses", messages: "/messages" });
