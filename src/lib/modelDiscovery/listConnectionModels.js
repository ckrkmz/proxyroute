import { brokerModels, isBrokerKey } from "open-sse/utils/credentialBroker.js";
import "server-only";

import { AI_PROVIDERS, isOpenAICompatibleProvider, isAnthropicCompatibleProvider } from "@/shared/constants/providers";
import { GEMINI_CONFIG, ZED_HOSTED_CONFIG } from "@/lib/oauth/constants/oauth";
import { updateProviderCredentials } from "@/sse/services/tokenRefresh";
import { refreshGoogleToken } from "open-sse/services/tokenRefresh.js";
import { resolveOllamaLocalHost } from "open-sse/config/providers.js";
import { getModelsByProviderId } from "open-sse/config/providerModels.js";
import { ANTIGRAVITY_IDE_BASE_URL, ANTIGRAVITY_IDE_USER_AGENT, ANTIGRAVITY_IDE_VERSION } from "open-sse/providers/shared.js";
import { resolveKiroModels } from "open-sse/services/kiroModels.js";
import { resolveKimchiModels } from "open-sse/services/kimchiModels.js";
import { resolveQoderModels } from "open-sse/services/qoderModels.js";
import { resolveGrokCliModels } from "open-sse/services/grokCliModels.js";
import { resolveConnectionProxyConfig } from "@/lib/network/connectionProxy";
import { resolveCursorModels } from "open-sse/services/cursorModels.js";
import { resolveZedModels } from "open-sse/shared/zedAuth.js";
import { resolveClineModels, resolveClinepassModels } from "open-sse/services/clinepassModels.js";
import { NOUS_MODELS_URL, normalizeNousModels } from "open-sse/services/nous.js";
import { resolveCommandCodeModels } from "open-sse/services/commandcodeModels.js";
import { resolveCopilotModels } from "open-sse/services/copilotModels.js";
import { getCapabilitiesForModel } from "open-sse/providers/capabilities.js";
import { getThinkingLevels } from "open-sse/providers/thinkingLevels.js";
import { buildOAuthResolver, INTERNAL_MODELS_FETCH_HEADER, parseOpenAIStyleModels, resolveCodexModels, resolveCodexPickerModels } from "@/lib/providerModelResolvers";
import { proxyAwareFetch } from "open-sse/utils/proxyFetch.js";
import { builtinLoopbackProvider, fetchProviderUrl, providerUrlPolicyError } from "@/lib/network/providerUrlPolicy";
import { fetchPublic } from "@/shared/utils/ssrfGuard.js";
import { FILTERS, isSelectableOpenCodeFreeModel } from "@/lib/providerCatalogFilters.js";

/**
 * Fill in what the provider omitted, in the field names the pickers already read.
 *
 * Live catalogs are inconsistent: commandcode reports isVL / isReasoning /
 * contextLength, cursor and zed report almost nothing. Consumers that seed a
 * model's capabilities (CLI-tool cards) otherwise fall back to a text-only,
 * non-reasoning default for every live model. The local registry already knows
 * most of it, so only fill gaps and never overwrite what the provider said.
 */
export const withModelCapabilities = (provider, models) => {
  if (!Array.isArray(models)) return [];

  return models.map((model) => {
    const id = model?.id || model?.slug || model?.model;
    if (!id) return model;

    const caps = getCapabilitiesForModel(provider, id);
    const levels = getThinkingLevels(provider, id);

    return {
      ...model,
      contextLength: model.contextLength ?? caps.contextWindow,
      isVL: model.isVL ?? caps.vision,
      isReasoning: model.isReasoning ?? caps.reasoning,
      ...(Array.isArray(levels) && levels.length > 0 ? { thinking_levels: levels } : {}),
    };
  });
};

function catalogFailure(provider, status = 500) {
  console.warn("[provider models]", provider, Number.isInteger(status) ? status : 500);
}

const GEMINI_CLI_MODELS_URL = "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";

const parseGeminiCliModels = (data, { discovery } = {}) => {
  if (Array.isArray(data?.models)) {
    return data.models
      .map((item) => {
        const id = item?.id || item?.model || item?.name;
        if (!id) return null;
        return { ...(discovery && item), id, name: item?.displayName || item?.name || id };
      })
      .filter(Boolean);
  }

  if (data?.models && typeof data.models === "object") {
    return Object.entries(data.models)
      .filter(([, info]) => !info?.isInternal)
      .map(([id, info]) => ({
        ...(discovery && info),
        id,
        name: info?.displayName || info?.name || id,
      }));
  }

  return [];
};

const createOpenAIModelsConfig = (url) => ({
  url,
  method: "GET",
  headers: { "Content-Type": "application/json" },
  authHeader: "Authorization",
  authPrefix: "Bearer ",
  parseResponse: (data) => parseOpenAIStyleModels(data)
});

const normalizeRoutedNousModels = (data) => normalizeNousModels(data).map((model) => ({
  ...model,
  // Live upstream IDs include a vendor namespace (for example,
  // stepfun/step-5-preview:free). Prefix the owning proxyroute provider so Basic
  // Chat does not parse that namespace as the provider itself.
  id: `nous/${model.id}`,
  upstreamModelId: model.id,
}));

const getStaticProviderModels = (providerId) =>
  getModelsByProviderId(providerId).map((model) => ({
    ...model,
    id: model.id,
    name: model.name || model.id,
  }));

// Qoder shares one resolver across intl (qoder) and CN (qoder-cn); the
// credentials carry the connection's provider so qoderModels picks the right
// region's catalog endpoint, and the ids keep the provider prefix.
function buildQoderModelsResolver(providerId) {
  return {
    customResolver: async (connection, { signal }) => {
      const credentials = {
        provider: providerId,
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        refreshToken: connection.refreshToken,
        email: connection.email,
        displayName: connection.displayName,
        providerSpecificData: connection.providerSpecificData || {},
      };
      let warning;
      try {
        const result = await resolveQoderModels(credentials, { forceRefresh: true, signal });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              // Use the canonical "<providerId>/<key>" id so the dashboard
              // surfaces the same identifier the chat router expects.
              id: `${providerId}/${m.id}`,
              name: m.name,
              contextLength: m.contextLength,
              isVL: m.isVL,
              isReasoning: m.isReasoning,
              maxOutputTokens: m.maxOutputTokens,
              description: m.description,
            })),
          };
        }
        warning = "Qoder returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Qoder models: ${error.message}`;
        catalogFailure(providerId, error.status);
      }
      return { models: [], warning };
    },
  };
}

// Provider models endpoints configuration
const PROVIDER_MODELS_CONFIG = {
  "muse": {
    url: "https://api.meta.ai/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json", "x-api-version": "1.0.0" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || [],
  },
  // OAuth (sk-ant-oat) token: Bearer + oauth beta header. Live list lets new
  // Claude models show up without waiting for a proxyroute release.
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1000",
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Anthropic-Beta": "oauth-2025-04-20",
      "Content-Type": "application/json"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data, { discovery }) => discovery ? data.data || []
      : (data.data || []).map((m) => ({ id: m.id, name: m.display_name || m.id }))
  },
  gemini: {
    url: "https://generativelanguage.googleapis.com/v1beta/models",
    discoveryQuery: { pageSize: "1000" },
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "x-goog-api-key",
    redirect: "error",
    parseResponse: (data) => data.models || []
  },
  codex: { customResolver: resolveCodexPickerModels, discoveryResolver: resolveCodexModels },
  antigravity: {
    // Live per-account catalog. fetchAvailableModels returns an object map
    // { models: { "<id>": { displayName, maxTokens, ... } } }.
    // Requires the Hub client fingerprint headers, otherwise Google returns 403.
    url: `${ANTIGRAVITY_IDE_BASE_URL}/v1internal:fetchAvailableModels`,
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_IDE_USER_AGENT,
      "X-Client-Name": "antigravity",
      "X-Client-Version": ANTIGRAVITY_IDE_VERSION,
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    body: {},
    parseResponse: (data, { discovery }) => Object.entries(data?.models || {})
      .filter(([id, info]) => !info?.isInternal && !id.includes("-disabled") && !id.startsWith("tab_"))
      .map(([id, info]) => ({
        ...(discovery && info),
        id,
        name: info?.displayName || id,
        contextLength: info?.maxTokens,
        maxOutputTokens: info?.maxOutputTokens,
        isVL: !!info?.supportsImages,
        isReasoning: !!info?.supportsThinking,
      }))
  },
  github: {
    url: "https://api.githubcopilot.com/models",
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Copilot-Integration-Id": "vscode-chat",
      "editor-version": "vscode/1.107.1",
      "editor-plugin-version": "copilot-chat/0.26.7",
      "user-agent": "GitHubCopilotChat/0.26.7"
    },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    discoveryResolver: async (connection, { signal }) => {
      const result = await resolveCopilotModels(connection, {
        signal,
        onCredentialsRefreshed: (refreshed) => updateProviderCredentials(connection.id, {
          ...refreshed, existingProviderSpecificData: connection.providerSpecificData,
        }),
      });
      return result ?? { models: [], warning: "Copilot catalog unavailable." };
    },
    parseResponse: (data) => {
      if (!data?.data) return [];
      // Filter out embeddings, non-chat models, and disabled models
      return data.data
        .filter(m => m.capabilities?.type === "chat")
        .filter(m => m.policy?.state !== "disabled") // Only return explicitly enabled models
        .map(m => ({
          id: m.id,
          name: m.name || m.id,
          version: m.version,
          capabilities: m.capabilities,
          isDefault: m.model_picker_enabled === true
        }));
    }
  },
  openai: createOpenAIModelsConfig("https://api.openai.com/v1/models"),
  openrouter: createOpenAIModelsConfig("https://openrouter.ai/api/v1/models"),
  nous: {
    ...createOpenAIModelsConfig(NOUS_MODELS_URL),
    parseResponse: normalizeRoutedNousModels,
  },
  // CommandCode's catalog URL needs no auth, but the route's token guard above
  // still requires a configured connection, so an empty key cannot enumerate it.
  commandcode: {
    customResolver: async (_connection, { signal }) => {
      const result = await resolveCommandCodeModels(signal ? (url, init) => fetch(url, { ...init, signal }) : fetch);
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("commandcode"),
        warning: "CommandCode returned no live models; falling back to static catalog.",
      };
    },
  },
  anthropic: {
    url: "https://api.anthropic.com/v1/models",
    discoveryQuery: { limit: "1000" },
    method: "GET",
    headers: {
      "Anthropic-Version": "2023-06-01",
      "Content-Type": "application/json"
    },
    authHeader: "x-api-key",
    parseResponse: (data) => data.data || []
  },

  alicode: {
    url: "https://coding.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alicode-intl": {
    url: "https://coding-intl.dashscope.aliyuncs.com/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "alims-intl": {
    url: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/models",
    method: "GET",
    headers: { "Content-Type": "application/json" },
    authHeader: "Authorization",
    authPrefix: "Bearer ",
    parseResponse: (data) => data.data || []
  },
  "volcengine-ark": createOpenAIModelsConfig("https://ark.cn-beijing.volces.com/api/coding/v3/models"),
  byteplus: createOpenAIModelsConfig("https://ark.ap-southeast.bytepluses.com/api/coding/v3/models"),

  // OpenAI-compatible API key providers
  deepseek: createOpenAIModelsConfig("https://api.deepseek.com/models"),
  groq: createOpenAIModelsConfig("https://api.groq.com/openai/v1/models"),
  xai: createOpenAIModelsConfig("https://api.x.ai/v1/models"),
  mistral: createOpenAIModelsConfig("https://api.mistral.ai/v1/models"),
  perplexity: createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  "perplexity-agent": createOpenAIModelsConfig("https://api.perplexity.ai/v1/models"),
  together: createOpenAIModelsConfig("https://api.together.xyz/v1/models"),
  fireworks: createOpenAIModelsConfig("https://api.fireworks.ai/inference/v1/models"),
  cerebras: createOpenAIModelsConfig("https://api.cerebras.ai/v1/models"),
  cohere: createOpenAIModelsConfig("https://api.cohere.ai/v1/models"),
  nebius: createOpenAIModelsConfig("https://api.studio.nebius.ai/v1/models"),
  siliconflow: createOpenAIModelsConfig("https://api.siliconflow.com/v1/models"),
  hyperbolic: createOpenAIModelsConfig("https://api.hyperbolic.xyz/v1/models"),
  ollama: createOpenAIModelsConfig("https://ollama.com/api/tags"),
  // ollama-local: url resolved dynamically below via providerSpecificData.baseUrl
  nanobanana: createOpenAIModelsConfig("https://api.nanobananaapi.ai/v1/models"),
  chutes: createOpenAIModelsConfig("https://llm.chutes.ai/v1/models"),
  nvidia: createOpenAIModelsConfig("https://integrate.api.nvidia.com/v1/models"),
  synthetic: createOpenAIModelsConfig("https://api.synthetic.new/openai/v1/models"),
  assemblyai: createOpenAIModelsConfig("https://api.assemblyai.com/v1/models"),
  "vercel-ai-gateway": createOpenAIModelsConfig("https://ai-gateway.vercel.sh/v1/models"),
  // OpenAI-compatible aggregators.
  tokenharbor: createOpenAIModelsConfig("https://tokenharbor.ai/v1/models"),
  dahl: createOpenAIModelsConfig("https://inference.dahl.global/v1/models"),
  atria: createOpenAIModelsConfig("https://api.atria-asi.ai/v1/models"),
  agnes: createOpenAIModelsConfig("https://apihub.agnes-ai.com/v1/models"),
  bai: createOpenAIModelsConfig("https://api.b.ai/v1/models"),
  kimchi: {
    customResolver: async (connection, { signal }) => {
      const result = await resolveKimchiModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
        providerSpecificData: connection.providerSpecificData || {},
      }, {
        forceRefresh: true, signal,
      });
      if (result?.models?.length) {
        return { models: result.models };
      }
      return {
        models: getStaticProviderModels("kimchi"),
        warning: "Kimchi returned no live models; falling back to static catalog.",
      };
    }
  },
  cursor: {
    customResolver: async (connection, { signal }) => {
      const result = await resolveCursorModels({
        accessToken: connection.accessToken,
        providerSpecificData: connection.providerSpecificData || {},
      }, { forceRefresh: true, signal });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cursor"),
        warning: "Cursor returned no live models; falling back to static catalog.",
      };
    },
  },
  // Zed has no static catalog by design (live /models only) — same cursor
  // direct pattern: resolve with the connection's own credentials (never
  // exposed to the browser), return rich metadata, drop disabled entries.
  // Empty/failure yields an explicit warning, never a silent zero list.
  zed: {
    customResolver: async (connection, { signal }) => {
      try {
        const result = await resolveZedModels({
          accessToken: connection.accessToken,
          providerSpecificData: connection.providerSpecificData || {},
        }, { config: ZED_HOSTED_CONFIG, forceRefresh: true, signal });
        const models = (result?.models || [])
          .filter((m) => m && !m.isDisabled)
          .map((m) => ({
            id: m.id,
            name: m.name || m.id,
            provider: m.provider,
            contextLength: m.contextLength,
            contextLengthInMaxMode: m.contextLengthInMaxMode,
            maxOutputTokens: m.maxOutputTokens,
            supportsTools: m.supportsTools,
            supportsImages: m.supportsImages,
            supportsThinking: m.supportsThinking,
            supportsDisablingThinking: m.supportsDisablingThinking,
            supportsFastMode: m.supportsFastMode,
            supportsServerSideCompaction: m.supportsServerSideCompaction,
            supportedEffortLevels: m.supportedEffortLevels || [],
            supportsStreamingTools: m.supportsStreamingTools,
            supportsParallelToolCalls: m.supportsParallelToolCalls,
          }));
        if (models.length > 0) return { models };
        return { models: [], warning: "Zed returned no live models." };
      } catch (error) {
        catalogFailure("zed", error.status);
        return { models: [], warning: `Failed to fetch Zed models: ${error.message}` };
      }
    },
  },

  // Cline/ClinePass share api.cline.bot/api/v1/models. The service layer already
  // handles Bearer-vs-`workos:` auth and swallows failures into null, so these follow
  // the cursor direct pattern (no refreshFn) and only differ in filtering:
  // cline returns the whole catalog verbatim, clinepass keeps cline-pass/* only.
  cline: {
    customResolver: async (connection) => {
      const result = await resolveClineModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("cline"),
        warning: "Cline returned no live models; falling back to static catalog.",
      };
    },
  },
  clinepass: {
    customResolver: async (connection) => {
      const result = await resolveClinepassModels({
        accessToken: connection.accessToken,
        apiKey: connection.apiKey,
      });
      if (result?.models?.length) return { models: result.models };
      return {
        models: getStaticProviderModels("clinepass"),
        warning: "ClinePass returned no live models; falling back to static catalog.",
      };
    },
  },

  // Custom resolvers (non-OpenAI-shaped APIs / token-refresh flows)
  kiro: {
    customResolver: async (connection, { signal }) => {
      const credentials = {
        accessToken: connection.accessToken,
        refreshToken: connection.refreshToken,
        providerSpecificData: connection.providerSpecificData || {}
      };
      let warning;
      try {
        const result = await resolveKiroModels(credentials, {
          signal,
          onCredentialsRefreshed: async (refreshed) => {
            if (refreshed?.accessToken) {
              await updateProviderCredentials(connection.id, {
                accessToken: refreshed.accessToken,
                refreshToken: refreshed.refreshToken || connection.refreshToken,
                expiresIn: refreshed.expiresIn,
              });
              connection.accessToken = refreshed.accessToken;
              if (refreshed.refreshToken) connection.refreshToken = refreshed.refreshToken;
            }
          }
        });
        if (result?.models?.length) {
          return {
            models: result.models.map((m) => ({
              id: m.id,
              name: m.name,
              upstreamModelId: m.upstreamModelId,
              contextLength: m.contextLength,
              rateMultiplier: m.rateMultiplier,
              capabilities: m.capabilities,
              description: m.description
            }))
          };
        }
        warning = "Kiro returned no models; falling back to static catalog.";
      } catch (error) {
        warning = `Failed to fetch Kiro models: ${error.message}`;
        catalogFailure("kiro", error.status);
      }
      return { models: [], warning };
    }
  },
  qoder: buildQoderModelsResolver("qoder"),
  "qoder-cn": buildQoderModelsResolver("qoder-cn"),
  "gemini-cli": {
    customResolver: buildOAuthResolver({
      refreshFn: (conn) => refreshGoogleToken(conn.refreshToken, GEMINI_CONFIG.clientId, GEMINI_CONFIG.clientSecret),
      fetchFn: (token, conn, { signal }) => {
        const projectId = conn.projectId || conn.providerSpecificData?.projectId;
        const body = projectId ? { project: projectId } : {};
        return fetch(GEMINI_CLI_MODELS_URL, {
          signal,
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${token}`,
            "User-Agent": "google-api-nodejs-client/9.15.1",
            "X-Goog-Api-Client": "google-cloud-sdk vscode_cloudshelleditor/0.1"
          },
          body: JSON.stringify(body)
        });
      },
      parseFn: parseGeminiCliModels,
      errorLabel: "Failed to fetch Gemini CLI models"
    })
  },
  "grok-cli": {
    customResolver: async (connection, { signal }) => {
      const proxy = await resolveConnectionProxyConfig(connection.providerSpecificData || {});
      const result = await resolveGrokCliModels({
        ...connection,
        connectionId: connection.id,
      }, {
        log: null,
        fetchFn: (url, init, proxy) => proxyAwareFetch(url, { ...init, signal }, proxy),
        proxyOptions: {
          connectionProxyEnabled: proxy.connectionProxyEnabled === true,
          connectionProxyUrl: proxy.connectionProxyUrl || "",
          connectionNoProxy: proxy.connectionNoProxy || "",
          vercelRelayUrl: proxy.vercelRelayUrl || "",
          ...(proxy.relaySecret != null && { relaySecret: proxy.relaySecret }),
          strictProxy: proxy.strictProxy === true,
        },
        onCredentialsRefreshed: async (refreshed) => {
          await updateProviderCredentials(connection.id, {
            ...refreshed,
            existingProviderSpecificData: connection.providerSpecificData || {},
          });
        },
      });
      if (result.models.length) return result;
      return {
        models: getStaticProviderModels("grok-cli"),
        warning: result.warning || "Grok CLI returned no live models; using static catalog.",
      };
    },
  },
  "ollama-local": {
    customResolver: async (connection, { signal, discovery }) => {
      const url = `${resolveOllamaLocalHost(connection)}/api/tags`;
      const response = await fetchProviderUrl(url, {
        ...(discovery && { redirect: "error" }),
        ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }),
        method: "GET",
        headers: { "Content-Type": "application/json" }
      }, { builtinLoopback: builtinLoopbackProvider(connection.provider, connection.providerSpecificData) });
      if (!response.ok) {
        return upstreamFailure("ollama-local", response.status);
      }
      const data = await response.json();
      return { models: parseOpenAIStyleModels(data) };
    }
  }
};

// Registry catalogs used by the provider page. Only use known vendor catalog
// types here; for example, models.dev suggestions aren't a provider's catalog.
const PUBLIC_CATALOG_TYPES = new Set(["openai", "openrouter-free", "opencode-free", "opencode-go", "airforce-free", "minimax-code"]);

function getPublicCatalog(provider) {
  const catalog = AI_PROVIDERS[provider]?.modelsFetcher;
  return PUBLIC_CATALOG_TYPES.has(catalog?.type) ? catalog : null;
}

export function supportsConnectionModels(provider) {
  return isOpenAICompatibleProvider(provider)
    || isAnthropicCompatibleProvider(provider)
    || Object.hasOwn(PROVIDER_MODELS_CONFIG, provider)
    || !!getPublicCatalog(provider);
}

async function listPublicCatalog(provider, catalog, signal) {
  const isFreeOpenCode = provider === "opencode";
  const response = await fetchPublic(catalog.url, {
    redirect: "error",
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    ...(isFreeOpenCode && { headers: { "x-opencode-client": "desktop" } }),
  });
  if (!response.ok) return upstreamFailure(provider, response.status);
  const data = await response.json();
  if (catalog.type === "minimax-code") return { models: FILTERS[catalog.type]([data]) };
  const models = parseOpenAIStyleModels(data);
  if (isFreeOpenCode && Array.isArray(models)) {
    return { models: models
      .filter((model) => isSelectableOpenCodeFreeModel(model?.id || model?.name))
      .map((model) => ({ ...model, id: model.id || model.name })) };
  }
  return { models };
}

function upstreamFailure(provider, status) {
  catalogFailure(provider, status);
  return { error: `Failed to fetch models: ${status}`, status };
}

async function listCompatibleModels(connection, { signal, discovery }, anthropic) {
  let baseUrl = connection.providerSpecificData?.baseUrl;
  if (!baseUrl) {
    const label = anthropic ? "Anthropic" : "OpenAI";
    return { error: `No base URL configured for ${label} compatible provider`, status: 400 };
  }

  baseUrl = baseUrl.replace(/\/$/, "");
  if (anthropic && baseUrl.endsWith("/messages")) baseUrl = baseUrl.slice(0, -9);

  const response = await fetchProviderUrl(`${baseUrl}/models`, {
    redirect: "error",
    ...(signal && { signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]) }),
    method: "GET",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${connection.apiKey}`,
      ...(anthropic && { "x-api-key": connection.apiKey, "anthropic-version": "2023-06-01" }),
      // Other proxyroute instances use this marker to avoid nested /models calls.
      ...(discovery && { [INTERNAL_MODELS_FETCH_HEADER]: "1" }),
    },
  });

  if (!response.ok) return upstreamFailure(connection.provider, response.status);

  const data = await response.json();
  return { models: data.data || data.models || [] };
}

// Use the same upstream catalog for the picker and background discovery. Only
// the picker needs synthetic Codex variants and inferred display capabilities.
export async function listConnectionModels(connection, options = {}) {
  const { provider } = connection;
  try {
    if (isBrokerKey(connection.apiKey)) {
      const models = await brokerModels(connection.apiKey, connection.providerSpecificData, { provider, signal: options.signal });
      return { models: models.map(id => ({ id })) };
    }
    if (isOpenAICompatibleProvider(provider)) return await listCompatibleModels(connection, options, false);
    if (isAnthropicCompatibleProvider(provider)) return await listCompatibleModels(connection, options, true);
    if (!Object.hasOwn(PROVIDER_MODELS_CONFIG, provider)) {
      const catalog = options.discovery && getPublicCatalog(provider);
      if (catalog) return await listPublicCatalog(provider, catalog, options.signal);
      return { error: `Provider ${provider} does not support models listing`, status: 400 };
    }

    const config = PROVIDER_MODELS_CONFIG[provider];
    const resolver = (options.discovery && config.discoveryResolver) || config.customResolver;
    if (resolver) return await resolver(connection, options);

    const token = connection.providerSpecificData?.copilotToken || connection.accessToken || connection.apiKey;
    if (!token) return { error: "No valid token found", status: 401 };

    const headers = { ...config.headers };
    if (config.authHeader) headers[config.authHeader] = (config.authPrefix || "") + token;

    const url = options.discovery && config.discoveryQuery
      ? `${config.url}?${new URLSearchParams(config.discoveryQuery)}`
      : config.url;
    const response = await fetch(url, {
      method: config.method,
      headers,
      ...(config.redirect && { redirect: config.redirect }),
      ...(options.discovery && { cache: "no-store" }),
      ...(options.signal && { signal: options.signal }),
      ...(config.body && config.method === "POST" && { body: JSON.stringify(config.body) }),
    });
    if (!response.ok) return upstreamFailure(provider, response.status);

    return { models: config.parseResponse(await response.json(), options) };
  } catch (error) {
    const blocked = providerUrlPolicyError(error);
    if (blocked) return { error: blocked, status: 400 };
    catalogFailure(provider);
    return { error: "Failed to fetch models", status: 500 };
  }
}
