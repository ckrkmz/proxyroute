import { assertProxyConfigUrl } from "./providerUrlPolicy.js";

function normalizeString(value) {
  if (value === undefined || value === null) return "";
  return String(value).trim();
}

export function applyOutboundProxyEnv(
  { outboundProxyEnabled, outboundProxyUrl, outboundNoProxy } = {}
) {
  if (typeof process === "undefined" || !process.env) return;
  const enabled = Boolean(outboundProxyEnabled);
  const proxyUrl = normalizeString(outboundProxyUrl);
  const noProxy = normalizeString(outboundNoProxy);

  // If disabled, only clear env vars we previously managed.
  if (!enabled) {
    if (process.env.PROXYROUTE_PROXY_MANAGED === "1") {
      if (process.env.PROXYROUTE_PROXY_URL) {
        delete process.env.HTTP_PROXY;
        delete process.env.HTTPS_PROXY;
        delete process.env.ALL_PROXY;
      }
      if (process.env.PROXYROUTE_NO_PROXY) delete process.env.NO_PROXY;
      delete process.env.PROXYROUTE_PROXY_MANAGED;
      delete process.env.PROXYROUTE_PROXY_URL;
      delete process.env.PROXYROUTE_NO_PROXY;
    }
    return;
  }

  // When enabled:
  // - If values are provided, write them and mark as managed
  // - If values are empty, do not touch externally-provided env,
  //   but do clear values we previously managed.
  const wasManaged = process.env.PROXYROUTE_PROXY_MANAGED === "1";
  let validated;
  if (proxyUrl) {
    try {
      validated = assertProxyConfigUrl(proxyUrl).url.href;
    } catch (error) {
      console.warn(`[OutboundProxy] ${error.message}`);
    }
  }
  let managed = false;

  if (wasManaged) {
    if (!validated && process.env.PROXYROUTE_PROXY_URL) {
      delete process.env.HTTP_PROXY;
      delete process.env.HTTPS_PROXY;
      delete process.env.ALL_PROXY;
      delete process.env.PROXYROUTE_PROXY_URL;
    }
    if (!noProxy && process.env.PROXYROUTE_NO_PROXY) {
      delete process.env.NO_PROXY;
      delete process.env.PROXYROUTE_NO_PROXY;
    }
  }

  if (validated) {
    process.env.HTTP_PROXY = validated;
    process.env.HTTPS_PROXY = validated;
    process.env.ALL_PROXY = validated;
    process.env.PROXYROUTE_PROXY_URL = validated;
    managed = true;
  }

  if (noProxy) {
    process.env.NO_PROXY = noProxy;
    process.env.PROXYROUTE_NO_PROXY = noProxy;
    managed = true;
  }

  if (managed) {
    process.env.PROXYROUTE_PROXY_MANAGED = "1";
  } else if (wasManaged) {
    // If we previously managed env but now cleared everything, drop the marker.
    delete process.env.PROXYROUTE_PROXY_MANAGED;
  }
}
