import { DEFAULT_MAX_TOKENS } from "../../config/runtimeConfig.js";

// Claude requires max_tokens. A fallback for missing input must not cap explicit requests.
export function adjustMaxTokens(body, ceiling) {
  const requested = body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens;
  if (requested == null) return ceiling || DEFAULT_MAX_TOKENS;
  return ceiling ? Math.min(requested, ceiling) : requested;
}
