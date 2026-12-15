import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { errorResponse, requestError } from "./error.js";

export async function readBounded(stream, limit, signal, oversizedStatus = HTTP_STATUS.PAYLOAD_TOO_LARGE) {
  if (!stream) throw Object.assign(new Error("Missing body"), { status: HTTP_STATUS.BAD_REQUEST });
  const reader = stream.getReader();
  const chunks = [];
  let size = 0;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    while (true) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > limit) throw Object.assign(new Error("Body exceeds size limit"), { status: oversizedStatus });
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function readBoundedBody(message, limit, signal = message.signal) {
  if (Number(message.headers.get("content-length")) > limit) {
    void message.body?.cancel().catch(() => {});
    throw requestError(HTTP_STATUS.PAYLOAD_TOO_LARGE, "Body exceeds size limit");
  }
  try {
    return await readBounded(message.body, limit, signal);
  } catch (error) {
    if (error.status === HTTP_STATUS.PAYLOAD_TOO_LARGE) throw requestError(error.status, error.message);
    throw error;
  }
}

export async function readBoundedJson(request, limit) {
  const bytes = await readBoundedBody(request, limit);
  return JSON.parse(new TextDecoder().decode(bytes));
}

export function oversizedBodyResponse(error, headers) {
  if (error?.status === HTTP_STATUS.PAYLOAD_TOO_LARGE) {
    return errorResponse(error.status, "Body exceeds size limit", headers);
  }
  return null;
}
