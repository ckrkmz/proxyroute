import trustedProxies from "../../../trusted-proxies.cjs";
import { hasTrustedPeerHeaders, isVerifiedLoopbackPeer } from "./trustedPeer.js";

export function shouldUseSecureCookie(request) {
  return process.env.AUTH_COOKIE_SECURE === "true" ||
    request?.headers?.get?.("x-forwarded-proto") === "https" ||
    request?.url?.startsWith("https://") === true;
}

// The auth cookie only permits cleartext for loopback and SSH local port forwarding.
export function dashboardCookieTransport(request) {
  const headers = request?.headers;
  const peerStamped = headers && hasTrustedPeerHeaders(request);
  if (peerStamped && trustedProxies.parseTrustedProxies(process.env.TRUSTED_PROXIES)
      .isTrusted(headers.get("x-pr-socket-ip")) && headers.get("x-forwarded-proto") === "https") return "https";
  let url;
  try { url = new URL(request?.url); } catch { return null; }
  if (!peerStamped && url.protocol === "https:") return "https";
  if (process.env.AUTH_COOKIE_SECURE === "true") return null;

  // Require a loopback host as well as a local connection. Next dev has no socket stamp.
  const host = headers?.get("host") ?? url.host;
  if (/[/\\?#@,%\s]/.test(host)) return null;
  let hostname;
  try { hostname = new URL("http://" + host).hostname; } catch { return null; }
  const localHost = hostname === "localhost" || trustedProxies.isLoopbackIp(hostname.replace(/^\[|\]$/g, ""));
  if (!localHost) return null;
  if (peerStamped) {
    const bridge = process.env.PROXYROUTE_DOCKER_LOOPBACK === "1" && process.env.PROXYROUTE_DOCKER_PEER &&
      trustedProxies.normalizeIp(headers.get("x-pr-socket-ip")) === process.env.PROXYROUTE_DOCKER_PEER;
    return !headers.has("x-pr-via-proxy") && (isVerifiedLoopbackPeer(request) || bridge) ? "loopback" : null;
  }
  return process.env.NODE_ENV === "development" ? "loopback" : null;
}
