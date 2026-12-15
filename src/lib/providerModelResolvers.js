import codexProvider from "open-sse/providers/registry/codex.js";
import { codexIdentityHeaders } from "open-sse/utils/codexIdentity.js";
import { refreshCodexToken, refreshRejectedCredentials } from "@/sse/services/tokenRefresh";
import { withCodexReviewModels } from "open-sse/providers/models/helpers.js";

// Prevent recursive /models requests between connected proxyroute instances.
export const INTERNAL_MODELS_FETCH_HEADER = "x-pr-internal-models-fetch";

export const parseOpenAIStyleModels = (data, fallback = []) => {
  if (Array.isArray(data)) return data;
  return data?.data || data?.models || data?.results || fallback;
};

// Generic custom resolver for OAuth providers that need refresh-on-401 + token persist.
export const buildOAuthResolver = ({ refreshFn, fetchFn, parseFn, errorLabel }) => async (connection, options = {}) => {
  const { accessToken, refreshToken } = connection;
  if (!accessToken) {
    return { error: "No valid token found", status: 401 };
  }
  let warning;
  try {
    let response = await fetchFn(accessToken, connection, options);
    if (!response.ok && (response.status === 401 || response.status === 403) && refreshToken) {
      // Shares the inference path's per-connection lock: re-reads the stored tokens and
      // persists the result, so discovery never spends a refresh token already rotated.
      const credentials = { ...connection, connectionId: connection.id };
      const refreshed = await refreshRejectedCredentials(connection.provider, credentials, () => refreshFn(credentials));
      if (refreshed?.accessToken) {
        connection.accessToken = refreshed.accessToken;
        if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
        options.signal?.throwIfAborted();
        response = await fetchFn(refreshed.accessToken, connection, options);
      }
    }
    if (response.ok) {
      const data = await response.json();
      const models = parseFn(data, options);
      return { models };
    } else {
      const errorText = await response.text();
      warning = `${errorLabel}: ${response.status} ${errorText}`;
      console.warn("[provider models]", connection.provider, response.status);
    }
  } catch (error) {
    warning = `${errorLabel}: ${error.message}`;
    console.warn("[provider models]", connection.provider, 500);
  }
  return { models: [], warning };
};

// Model discovery must identify as the same Codex CLI version as inference.
const CODEX_MODELS_URL = `https://chatgpt.com/backend-api/codex/models?client_version=${codexProvider.transport.cliVersion}`;

function parseCodexModels(data) {
  const rows = parseOpenAIStyleModels(data, null);
  if (!Array.isArray(rows)) throw new Error("Invalid Codex model catalog");
  const models = rows.flatMap(model => {
    const id = model?.id || model?.slug || model?.model || model?.name;
    if (typeof id !== "string" || !id.trim()) return [];
    return [{ ...model, id, name: model.display_name || model.displayName || model.name || id }];
  });
  if (rows.length && !models.length) throw new Error("Missing Codex model IDs");
  return models;
}

const fetchCodexModels = buildOAuthResolver({
  refreshFn: (conn) => refreshCodexToken(conn.refreshToken, null),
  fetchFn: (token, connection, { signal }) => fetch(CODEX_MODELS_URL, {
    method: "GET",
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    headers: {
      ...codexIdentityHeaders(connection?.providerSpecificData),
      "Content-Type": "application/json",
      "Accept": "application/json",
      "Authorization": `Bearer ${token}`,
    }
  }),
  parseFn: parseCodexModels,
  errorLabel: "Failed to fetch Codex models"
});

// Both route bundles can request the same account at once. Share the fetch,
// including the 401 retry, so only one request rotates its refresh token.
const pending = globalThis.__proxyRouteCodexCatalogRequests ??= new Map();
export function resolveCodexModels(connection, options) {
  if (!pending.has(connection.id)) {
    pending.set(connection.id, fetchCodexModels(connection, options).finally(() => pending.delete(connection.id)));
  }
  return pending.get(connection.id);
}

export async function resolveCodexPickerModels(connection) {
  const result = await resolveCodexModels(connection);
  if (!result.models) return result;
  return { ...result, models: result.models.flatMap(model =>
    model.id.toLowerCase().includes("embed") ? [model] : withCodexReviewModels([model])) };
}
