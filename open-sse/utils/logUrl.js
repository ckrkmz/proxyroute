/** Render an upstream URL without userinfo, query, or fragment. */
export function logUrl(input) {
  try {
    const { origin, protocol, host, pathname } = new URL(input);
    if (host) return (origin === "null" ? `${protocol}//${host}` : origin) + pathname;
  } catch {
    // Invalid input can itself contain a credential.
  }
  return "unparseable-url";
}
