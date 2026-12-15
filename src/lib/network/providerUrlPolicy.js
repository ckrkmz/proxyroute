import { assertFetchUrlResolved, createGuardedLookup, fetchPublic, isBlockedAddress } from "../../shared/utils/ssrfGuard.js";
import trustedProxies from "../../../trusted-proxies.cjs";

export const privateProviderUrlsAllowed = () => process.env.ALLOW_PRIVATE_PROVIDER_URLS === "true";

export async function assertProviderUrl(url, { requireResolution = false, signal, allowPrivate = privateProviderUrlsAllowed() } = {}) {
  signal?.throwIfAborted();
  const check = assertFetchUrlResolved(url, { allowPrivate, requireResolution });
  if (!signal) return check;
  let abort;
  try {
    await Promise.race([check, new Promise((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function assertProviderBaseUrl(url) {
  if (typeof url !== "string" || /[?#]/.test(url)) {
    throw new Error("Blocked URL: expected a base URL without a query or fragment");
  }
  await assertProviderUrl(url);
}

export function createProviderLookup(allowPrivate) {
  return createGuardedLookup((address) =>
    isBlockedAddress(address, allowPrivate) && !(allowPrivate && trustedProxies.isLoopbackIp(address))
  );
}

export function hasConfigurableProviderBase(provider, data) {
  // Ollama has a separate local host setting and defaults to loopback.
  return provider !== "ollama-local" && Boolean(data?.baseUrl || (provider === "azure" && data?.azureEndpoint));
}

export function fetchProviderUrl(url, init = {}) {
  return fetchPublic(url, { signal: AbortSignal.timeout(10000), ...init }, { allowPrivate: privateProviderUrlsAllowed() });
}

export function providerUrlPolicyError(error) {
  for (const candidate of [error, error?.cause]) {
    if (candidate?.message?.startsWith("Blocked URL:")) return candidate.message;
    if (candidate?.code === "ERR_INVALID_URL") return "Blocked URL: invalid URL";
  }
  return null;
}
