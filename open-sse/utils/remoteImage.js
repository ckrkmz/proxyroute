import { fetchPublic } from "../../src/shared/utils/ssrfGuard.js";
import { FETCH_TIMEOUT_MS, MAX_IMAGE_BYTES } from "../config/mediaConfig.js";
import { HTTP_STATUS } from "../config/runtimeConfig.js";
import { readBoundedBody } from "./boundedBody.js";
import { requestError } from "./error.js";

export async function downloadImage(url, { signal, userAgent } = {}) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const fetchSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  try {
    const response = await fetchPublic(url, {
      credentials: "omit",
      signal: fetchSignal,
      headers: { Accept: "image/*", ...(userAgent && { "User-Agent": userAgent }) },
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`Failed to fetch image: ${response.status}`);
    }
    const bytes = await readBoundedBody(response, MAX_IMAGE_BYTES, fetchSignal);
    const mime = (response.headers.get("content-type") || "").split(";")[0].trim();
    return { bytes, mime };
  } catch (error) {
    if (error.requestScoped) throw error;
    throw requestError(
      timeout.aborted ? HTTP_STATUS.GATEWAY_TIMEOUT : HTTP_STATUS.BAD_REQUEST,
      error.message || "Failed to fetch image"
    );
  }
}
