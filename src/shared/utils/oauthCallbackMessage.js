const loopbackHosts = new Set(["localhost", "127.0.0.1"]);

export function parseOAuthCallback(data, expectedState) {
  if (!data || typeof data !== "object" || Array.isArray(data) ||
      typeof expectedState !== "string" || !expectedState || data.state !== expectedState) return null;
  const { state, code, token, error, errorDescription } = data;
  if ([code, token, error, errorDescription].some(value => value != null && typeof value !== "string")) return null;
  if ([code, token, error].filter(value => value?.length).length !== 1) return null;
  return { state, code, token, error, errorDescription };
}

export function readOAuthPopupMessage(event, { origin, popup, redirectUri, state }) {
  if (!popup || event.source !== popup || !event.origin || event.origin === "null" ||
      event.data?.type !== "oauth_callback") return null;
  if (event.origin !== origin) {
    try {
      const callback = new URL(redirectUri);
      if (callback.protocol !== "http:" || !loopbackHosts.has(callback.hostname) ||
          event.origin !== callback.origin) return null;
    } catch {
      return null;
    }
  }
  return parseOAuthCallback(event.data.data, state);
}

export function oauthCallbackTargets(href) {
  const callback = new URL(href);
  const targets = [callback.origin];
  // Browser OAuth typically returns to localhost. The dashboard can also be
  // open on its other loopback name at the same scheme and port.
  if (callback.protocol === "http:" && loopbackHosts.has(callback.hostname)) {
    callback.hostname = callback.hostname === "localhost" ? "127.0.0.1" : "localhost";
    targets.push(callback.origin);
  }
  return targets;
}
