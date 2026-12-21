import { logTarget } from "./logRedaction.cjs";

/** Render an upstream URL without userinfo, query, or fragment. */
export function logUrl(input) {
  try {
    const url = new URL(input);
    if (url.host) return logTarget(url.href);
  } catch {
    // Invalid input can itself contain a credential.
  }
  return "unparseable-url";
}
