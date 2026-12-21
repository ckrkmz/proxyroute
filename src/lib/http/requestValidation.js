export const DEFAULT_JSON_LIMIT = 64 * 1024;

// Messages must be fixed public text selected by the route.
export class InputError extends Error {
  constructor(message = "Invalid request", status = 400) {
    super(message);
    this.status = status;
  }
}

export function isJsonObject(value) {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

export async function readJsonObject(request, {
  maxBytes = DEFAULT_JSON_LIMIT,
  requireJson = true,
  invalidMessage = "Invalid JSON object",
  oversizedMessage = "Request body too large",
  oversizedStatus = 413,
} = {}) {
  if (requireJson && request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    throw new InputError("JSON content type required", 415);
  }
  const tooLarge = () => new InputError(oversizedMessage, oversizedStatus);
  if (Number(request.headers.get("content-length")) > maxBytes) throw tooLarge();
  if (!request.body) throw new InputError(invalidMessage);

  const reader = request.body.getReader();
  let bytes = new Uint8Array(0);
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      const nextSize = size + value.byteLength;
      if (nextSize > maxBytes) {
        void reader.cancel().catch(() => {});
        throw tooLarge();
      }
      if (nextSize > bytes.byteLength) {
        // Keep allocation bounded even when the body arrives as many tiny chunks.
        const expanded = new Uint8Array(Math.min(maxBytes, Math.max(nextSize, bytes.byteLength * 2, 1024)));
        expanded.set(bytes);
        bytes = expanded;
      }
      bytes.set(value, size);
      size = nextSize;
    }
    const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size)));
    if (!isJsonObject(body)) throw new InputError(invalidMessage);
    return body;
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError(invalidMessage);
  } finally {
    reader.releaseLock();
  }
}

export const integer = (min, max = Number.MAX_SAFE_INTEGER) =>
  value => Number.isSafeInteger(value) && value >= min && value <= max;
export const string = (max, min = 0) =>
  value => typeof value === "string" && value.length >= min && value.length <= max;
export const optional = validate => value => value === undefined || validate(value);
export const nullable = validate => value => value === null || validate(value);

// Project onto known fields. Extra keys never reach repositories or downstream code.
export function validateObject(value, fields, message) {
  if (!isJsonObject(value)) throw new InputError(message);
  const entries = [];
  for (const [key, validate] of Object.entries(fields)) {
    const present = Object.hasOwn(value, key);
    const field = present ? value[key] : undefined;
    if (!validate(field)) throw new InputError(message);
    if (present) entries.push([key, field]);
  }
  return Object.fromEntries(entries);
}

export function optionalIntegerQuery(request, key, message) {
  const values = new URL(request.url).searchParams.getAll(key);
  if (values.length === 0) return null;
  const value = Number(values[0]);
  if (values.length !== 1 || !/^[0-9]+$/.test(values[0]) || !integer(1)(value)) {
    throw new InputError(message);
  }
  return value;
}
