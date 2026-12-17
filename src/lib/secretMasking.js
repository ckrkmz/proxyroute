const MASK = "***";
export const METADATA_URL_KEY = /(?:url|endpoint|entrypoint|samlissuer)$/i;

// Legacy proxies also accept an authority without a scheme.
function parseMetadataUrl(value) {
  value = value.trim();
  const hasScheme = /^(?:[a-z][a-z\d+.-]*:\/\/|https?:)/i.test(value);
  return { hasScheme, url: new URL(hasScheme ? value : `http://${value}`) };
}

export function maskUrlUserinfo(value) {
  if (typeof value !== "string") return value;
  // Arbitrary query parameters and fragments can carry opaque credentials.
  if (/[?#]/.test(value)) return MASK;
  if (!value.includes("@")) return value;
  try {
    const { hasScheme, url } = parseMetadataUrl(value);
    if (!url.username && !url.password) return value;
    url.username = MASK;
    url.password = MASK;
    return hasScheme ? url.href : url.href.slice("http://".length);
  } catch {
    return MASK;
  }
}

export function isMaskedUrl(value) {
  if (value === MASK) return true;
  if (typeof value !== "string" || !value.includes("@")) return false;
  try {
    const url = parseMetadataUrl(value).url;
    return decodeURIComponent(url.username) === MASK && decodeURIComponent(url.password) === MASK;
  } catch {
    return false;
  }
}

export function restoreUrlUserinfo(value, stored) {
  if (typeof stored === "string" && value === maskUrlUserinfo(stored)) return stored;
  if (isMaskedUrl(value)) {
    throw new MaskedSecretError("Enter the credentials for the new URL");
  }
  return value;
}

export class MaskedSecretError extends Error {}

export function publicScalars(source, names) {
  return Object.fromEntries(names.filter(name => Object.hasOwn(source, name) &&
    (source[name] === null || ["boolean", "number", "string"].includes(typeof source[name])))
    .map(name => [name, source[name]]));
}

export function publicProviderNode(node) {
  const safe = publicScalars(node, ["id", "type", "name", "prefix", "apiType", "baseUrl", "createdAt", "updatedAt"]);
  return { ...safe, baseUrl: maskUrlUserinfo(safe.baseUrl) };
}

const isRecord = (value) => value && typeof value === "object" && !Array.isArray(value);

export function maskCustomHeaders(headers) {
  if (!isRecord(headers)) return {};
  return Object.fromEntries(Object.keys(headers).map((name) => [name, MASK]));
}

export function restoreCustomHeaders(headers, stored) {
  if (!isRecord(headers)) throw new MaskedSecretError("headers must be an object");
  const previous = new Map(Object.entries(stored || {}).map(([name, value]) => [name.toLowerCase(), value]));
  return Object.fromEntries(Object.entries(headers).map(([name, value]) => {
    if (value !== MASK) return [name, value];
    const original = stored && Object.hasOwn(stored, name) ? stored[name] : previous.get(name.toLowerCase());
    if (typeof original !== "string") throw new MaskedSecretError(`Enter the value for header ${name}`);
    return [name, original];
  }));
}

// These settings can contain URL fields and a provider -> override -> headers map.
function mapSettingsMetadata(value, transformUrl, transformHeaders, previous) {
  if (Array.isArray(value)) return value.map((entry, i) => mapSettingsMetadata(entry, transformUrl, transformHeaders, previous?.[i]));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, field]) => {
    const stored = previous && Object.hasOwn(previous, key) ? previous[key] : undefined;
    if (METADATA_URL_KEY.test(key) && typeof field === "string") return [key, transformUrl(field, stored)];
    if (key === "providerOverrides" && isRecord(field)) {
      return [key, Object.fromEntries(Object.entries(field).map(([provider, override]) => [
        provider, isRecord(override) && Object.hasOwn(override, "headers") ? {
          ...override, headers: transformHeaders(override.headers,
            stored && Object.hasOwn(stored, provider) ? stored[provider]?.headers : undefined),
        } : override,
      ]))];
    }
    return [key, mapSettingsMetadata(field, transformUrl, transformHeaders, stored)];
  }));
}

export const maskSettingsMetadata = (settings) =>
  mapSettingsMetadata(settings, maskUrlUserinfo, maskCustomHeaders);

export const restoreSettingsMetadata = (updates, stored) =>
  mapSettingsMetadata(updates, restoreUrlUserinfo, restoreCustomHeaders, stored);

export function hasMaskedSettingsMetadata(value) {
  if (Array.isArray(value)) return value.some(hasMaskedSettingsMetadata);
  if (!isRecord(value)) return false;
  return Object.entries(value).some(([key, field]) =>
    (METADATA_URL_KEY.test(key) && isMaskedUrl(field)) ||
    (key === "providerOverrides" && isRecord(field)) ||
    hasMaskedSettingsMetadata(field));
}
