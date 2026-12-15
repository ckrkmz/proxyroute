// Turns a connection's raw lastError into one plain sentence for the dashboard.
// The raw text stays available as a tooltip, so nothing is lost for debugging.
// Patterns are English templates; tf() translates them through the literals file.

const MODEL_UNAVAILABLE = /^Model unavailable on this account:\s*(.+)$/i;

const RULES = [
  {
    test: /refresh token (?:was rejected|invalid|reused)|token invalid or revoked|re-?auth(?:orize|orization)? (?:required|the connection)|invalid_grant|refresh_token_invalidated/i,
    text: "Sign-in expired. Re-authorize this account.",
  },
  {
    test: /usage limit|quota|rate.?limit|too many requests|\b429\b/i,
    text: "Usage limit reached. It resumes on its own when the limit resets.",
  },
  {
    test: /\b(401|403)\b|unauthorized|forbidden|invalid api key|permission/i,
    text: "The provider refused this account. Check the key or re-authorize.",
  },
  {
    test: /timeout|timed out|stall|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|socket|\b5\d\d\b/i,
    text: "The provider is not responding right now. It is retried automatically.",
  },
];

export function describeConnectionError(raw, tf) {
  if (!raw) return "";
  const text = String(raw);
  const model = text.match(MODEL_UNAVAILABLE)?.[1]?.trim();
  if (model) return tf("This account cannot use {model}. Other models still work.", { model });
  const rule = RULES.find((r) => r.test.test(text));
  return rule ? tf(rule.text) : text;
}
