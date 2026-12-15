import { createHash } from "node:crypto";
import { dispatchMedia } from "@/lib/observability/mediaDispatch.js";
import {
  getProviderCredentials,
  markAccountUnavailable,
  clearAccountError,
} from "../services/auth.js";
import { getSettings } from "@/lib/localDb";
import { getOwnedVideoJob, recordVideoJob } from "@/lib/db/index.js";
import { extractClientApiKey } from "@/shared/utils/clientApiKey.js";
import { getModelInfo } from "../services/model.js";
import { keyAccessForRecord, enforceKeyAccessResolved } from "../services/keyAccess.js";
import { readRequestKey } from "../services/requestKey.js";
import { handleVideoProxyCore, getVideoConfig, sanitizeSecrets } from "open-sse/handlers/videoCore.js";
import { errorResponse, unavailableResponse } from "open-sse/utils/error.js";
import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { MAX_VIDEO_REQUEST_BYTES } from "open-sse/config/mediaConfig.js";
import { readBoundedBody } from "open-sse/utils/boundedBody.js";
import { updateProviderCredentials, checkAndRefreshToken } from "../services/tokenRefresh.js";
import * as log from "../utils/logger.js";

const NO_AUTH_VIDEO_PROVIDERS = new Set(["veoaifree-web"]);

// Requests without a provider prefix (bare model id or a form body) default to xAI.
const DEFAULT_VIDEO_PROVIDER = "xai";

// Creation POSTs are billable jobs — only rotate to another account for
// errors that upstream rejects BEFORE creating a job (auth/quota). A 5xx may
// have created the job, so it is returned to the caller instead of re-sent.
const CREATE_ROTATION_STATUSES = new Set([
  HTTP_STATUS.UNAUTHORIZED,
  HTTP_STATUS.FORBIDDEN,
  HTTP_STATUS.RATE_LIMITED,
]);

async function readVideoKey(request, required) {
  if (!extractClientApiKey(request)) {
    return required ? { error: errorResponse(HTTP_STATUS.UNAUTHORIZED, "Missing API key") } : {};
  }
  const key = await readRequestKey(request);
  if (!key?.isActive || (key.expiresAt && key.expiresAt <= new Date().toISOString())) {
    return { error: errorResponse(HTTP_STATUS.UNAUTHORIZED, "Invalid API key") };
  }
  return { key };
}

/**
 * Read the request body once. Parse JSON to resolve the model; keep form bytes
 * and their boundary unless the client supplied a reserved field.
 */
async function readForwardableBody(request) {
  const contentType = request.headers.get("content-type") || "";
  let buf;
  try {
    buf = await readBoundedBody(request, MAX_VIDEO_REQUEST_BYTES);
  } catch (error) {
    const tooLarge = error.status === HTTP_STATUS.PAYLOAD_TOO_LARGE;
    return { error: tooLarge ? errorResponse(error.status, error.message) :
      errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid video request body") };
  }
  if (contentType.includes("application/json")) {
    const raw = new TextDecoder().decode(buf);
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid JSON body") };
    }
    return { raw, parsed, contentType };
  }
  if (contentType.toLowerCase().startsWith("multipart/form-data") && buf.includes("access_programs")) {
    try {
      const form = await new Response(buf, { headers: { "Content-Type": contentType } }).formData();
      if (form.has("access_programs")) {
        form.delete("access_programs");
        const sanitized = new Response(form);
        return { raw: Buffer.from(await sanitized.arrayBuffer()), parsed: null, contentType: sanitized.headers.get("content-type") };
      }
    } catch {
      return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, "Invalid multipart body") };
    }
  } else if (contentType.toLowerCase().startsWith("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(buf.toString());
    if (params.has("access_programs")) {
      params.delete("access_programs");
      return { raw: params.toString(), parsed: null, contentType };
    }
  }
  return { raw: buf, parsed: null, contentType };
}

async function resolveVideoProvider(parsedBody) {
  if (!parsedBody?.model) return { provider: DEFAULT_VIDEO_PROVIDER, model: null };

  const modelStr = String(parsedBody.model);
  const modelInfo = await getModelInfo(modelStr);
  if (!modelInfo.provider) {
    return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, "Combos are not supported for video generation") };
  }
  if (!getVideoConfig(modelInfo.provider)) {
    // Bare model ids (no explicit "provider/" prefix) fall back to the default
    // video provider — the prefix-less inference targets chat providers only.
    if (!modelStr.includes("/")) {
      return { provider: DEFAULT_VIDEO_PROVIDER, model: modelStr };
    }
    return { error: errorResponse(HTTP_STATUS.BAD_REQUEST, `Provider '${modelInfo.provider}' does not support video generation`) };
  }
  return { provider: modelInfo.provider, model: modelInfo.model };
}

function withConnectionHeader(response, connectionId) {
  if (!connectionId) return response;
  const headers = new Headers(response.headers);
  // Retained for clients that display the selected upstream connection.
  headers.set("x-proxyroute-connection-id", String(connectionId));
  return new Response(response.body, { status: response.status, headers });
}

/**
 * POST /v1/videos/{generations|edits|extensions} — async job creation proxy.
 */
export async function handleVideoCreate(request, action) {
  const { key, error } = await readVideoKey(request, (await getSettings()).requireApiKey);
  if (error) return error;

  const bodyInfo = await readForwardableBody(request);
  if (bodyInfo.error) return bodyInfo.error;

  const resolved = await resolveVideoProvider(bodyInfo.parsed);
  if (resolved.error) return resolved.error;
  const { provider, model } = resolved;
  if (!key && !getVideoConfig(provider).executorDriven) {
    return errorResponse(HTTP_STATUS.UNAUTHORIZED, "An API key is required to create an async video job");
  }

  // Per-key access control: the routed provider/model must be listed. A body
  // we cannot read a model from (multipart) is denied for restricted keys.
  const keyAccessDenied = await enforceKeyAccessResolved(
    key && keyAccessForRecord(key), bodyInfo.parsed?.model ? String(bodyInfo.parsed.model) : "", provider, model
  );
  if (keyAccessDenied) return keyAccessDenied;

  // Strip routing fields only when necessary so other requests keep their bytes.
  let forwardBody = bodyInfo.raw;
  if (bodyInfo.parsed && (Object.hasOwn(bodyInfo.parsed, "access_programs") || (model && bodyInfo.parsed.model !== model))) {
    const payload = { ...bodyInfo.parsed, ...(model && { model }) };
    delete payload.access_programs;
    forwardBody = JSON.stringify(payload);
  }

  const preferredConnectionId = request.headers.get("x-connection-id") || null;
  const clientIdempotencyKey = request.headers.get("idempotency-key");
  // A shared upstream connection must not replay one key's submission for another.
  const idempotencyKey = key && clientIdempotencyKey
    ? createHash("sha256").update(JSON.stringify([key.id, clientIdempotencyKey])).digest("hex")
    : null;

  // noAuth providers — executor-driven generation, no credential needed
  if (NO_AUTH_VIDEO_PROVIDERS.has(provider)) {
    const result = await dispatchMedia(handleVideoProxyCore, {
      provider,
      action,
      rawBody: forwardBody,
      contentType: bodyInfo.contentType || null,
      idempotencyKey: null,
      credentials: null,
      signal: request.signal,
      log,
    });
    if (result.success) return result.response;
    return errorResponse(result.status || HTTP_STATUS.BAD_GATEWAY, result.error || "Video generation failed");
  }

  const excludeConnectionIds = new Set();
  let lastError = null;
  let lastStatus = null;

  while (true) {
    const credentials = await getProviderCredentials(provider, excludeConnectionIds, model, { preferredConnectionId });
    if (credentials?.blockedProvider) return errorResponse(HTTP_STATUS.FORBIDDEN, credentials.lastError);

    if (!credentials || credentials.allRateLimited) {
      if (credentials?.allRateLimited) {
        const errorMsg = lastError || credentials.lastError || "Unavailable";
        const status = lastStatus || Number(credentials.lastErrorCode) || HTTP_STATUS.SERVICE_UNAVAILABLE;
        return unavailableResponse(status, `[${provider}/${model || "video"}] ${errorMsg}`, credentials.retryAfter, credentials.retryAfterHuman);
      }
      if (excludeConnectionIds.size === 0) {
        return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
      }
      return errorResponse(lastStatus || HTTP_STATUS.SERVICE_UNAVAILABLE, lastError || "All accounts unavailable");
    }

    const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

    const result = await dispatchMedia(handleVideoProxyCore, {
      provider,
      action,
      rawBody: forwardBody,
      contentType: bodyInfo.contentType || null,
      idempotencyKey,
      credentials: refreshedCredentials,
      signal: request.signal,
      log,
      onCredentialsRefreshed: async (newCreds) => {
        await updateProviderCredentials(credentials.connectionId, {
          accessToken: newCreds.accessToken,
          refreshToken: newCreds.refreshToken,
          // Executor-driven web providers rotate their cookie credential in place.
          apiKey: newCreds.apiKey,
          providerSpecificData: newCreds.providerSpecificData,
          testStatus: "active",
        });
      },
    });

    if (result.success) {
      if (result.jobId && !await recordVideoJob({
        requestId: result.jobId, apiKeyId: key.id, provider, model, connectionId: credentials.connectionId,
      })) {
        return errorResponse(HTTP_STATUS.NOT_FOUND, "Video job not found");
      }
      await clearAccountError(credentials.connectionId, credentials, model);
      log.info("VIDEO", `${provider.toUpperCase()} | ${action} accepted (connection ${credentials.connectionId})`);
      return withConnectionHeader(result.response, credentials.connectionId);
    }

    if (result.requestScoped) return result.response;
    // Record the failure (dashboard shows lastError/errorCode → user sees re-auth is needed)
    const { shouldFallback } = await markAccountUnavailable(
      credentials.connectionId, result.status, sanitizeSecrets(result.error, refreshedCredentials), provider, model
    );

    if (shouldFallback && CREATE_ROTATION_STATUSES.has(result.status)) {
      excludeConnectionIds.add(credentials.connectionId);
      lastError = result.error;
      lastStatus = result.status;
      continue;
    }

    return result.response;
  }
}

/**
 * GET /v1/videos/{request_id} — poll job status.
 * Jobs are account-bound upstream. The stored job owns routing and authorization.
 */
export async function handleVideoGet(request, requestId) {
  const { key, error } = await readVideoKey(request, true);
  if (error) return error;

  if (!requestId) return errorResponse(HTTP_STATUS.BAD_REQUEST, "Missing video request id");
  const job = await getOwnedVideoJob(requestId, key.id);
  if (!job) return errorResponse(HTTP_STATUS.NOT_FOUND, "Video job not found");
  const { provider, model, connectionId } = job;
  const denied = await enforceKeyAccessResolved(keyAccessForRecord(key), "", provider, model);
  if (denied) return denied;

  const credentials = await getProviderCredentials(provider, null, model, {
    preferredConnectionId: connectionId, requirePreferredConnection: true,
  });
  if (credentials?.blockedProvider) return errorResponse(HTTP_STATUS.FORBIDDEN, credentials.lastError);
  if (!credentials || credentials.allRateLimited || credentials.connectionId !== connectionId) {
    return errorResponse(HTTP_STATUS.BAD_REQUEST, `No credentials for provider: ${provider}`);
  }

  const refreshedCredentials = await checkAndRefreshToken(provider, credentials);

  const result = await dispatchMedia(handleVideoProxyCore, {
    provider,
    requestId,
    credentials: refreshedCredentials,
    signal: request.signal,
    log,
    onCredentialsRefreshed: async (newCreds) => {
      await updateProviderCredentials(credentials.connectionId, {
        accessToken: newCreds.accessToken,
        refreshToken: newCreds.refreshToken,
        providerSpecificData: newCreds.providerSpecificData,
        testStatus: "active",
      });
    },
  });

  if (result.success) {
    await clearAccountError(credentials.connectionId, credentials, model);
    return withConnectionHeader(result.response, credentials.connectionId);
  }

  if (result.requestScoped) return result.response;
  await markAccountUnavailable(
    credentials.connectionId, result.status, sanitizeSecrets(result.error, refreshedCredentials), provider, model
  );
  return result.response;
}
