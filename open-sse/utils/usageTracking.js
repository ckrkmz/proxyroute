/**
 * Token Usage Tracking - Extract, normalize, estimate and log token usage
 */

import { FORMATS } from "../translator/formats.js";

// Legacy per-chunk usage console line; off by default (superseded by "📊 done")
const DEBUG_USAGE = process.env.LOG_USAGE_VERBOSE === "1";

// ANSI color codes
export const COLORS = {
  reset: "\x1b[0m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m"
};

// Buffer tokens to prevent context errors
const BUFFER_TOKENS = 2000;

// Get HH:MM:SS timestamp
function getTimeString() {
  return new Date().toLocaleTimeString("en-US", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * Add buffer tokens to usage to prevent context errors
 * @param {object} usage - Usage object (any format)
 * @returns {object} Usage with buffer added
 */
export function addBufferToUsage(usage) {
  if (!usage || typeof usage !== "object") return usage;

  const result = { ...usage };

  // Claude format
  if (result.input_tokens !== undefined) {
    result.input_tokens += BUFFER_TOKENS;
  }

  // OpenAI format
  if (result.prompt_tokens !== undefined) {
    result.prompt_tokens += BUFFER_TOKENS;
  }

  // Calculate or update total_tokens
  if (result.total_tokens !== undefined) {
    result.total_tokens += BUFFER_TOKENS;
  } else if (result.prompt_tokens !== undefined && result.completion_tokens !== undefined) {
    // Calculate total_tokens if not exists
    result.total_tokens = result.prompt_tokens + result.completion_tokens;
  }

  return result;
}

export function filterUsageForFormat(usage, targetFormat) {
  if (!usage || typeof usage !== "object") return usage;

  // Helper to pick only defined fields from usage
  const pickFields = (fields) => {
    const filtered = {};
    for (const field of fields) {
      if (usage[field] !== undefined) {
        filtered[field] = usage[field];
      }
    }
    return filtered;
  };

  // Define allowed fields for each format
  const formatFields = {
    [FORMATS.CLAUDE]: [
      'input_tokens', 'output_tokens', 
      'cache_read_input_tokens', 'cache_creation_input_tokens',
      'estimated'
    ],
    [FORMATS.GEMINI]: [
      'promptTokenCount', 'candidatesTokenCount', 'totalTokenCount',
      'cachedContentTokenCount', 'thoughtsTokenCount',
      'estimated'
    ],
    [FORMATS.OPENAI_RESPONSES]: [
      'input_tokens', 'output_tokens',
      'input_tokens_details', 'output_tokens_details',
      'estimated'
    ],
    // OpenAI format (default for OPENAI, CODEX, KIRO, etc.)
    default: [
      'prompt_tokens', 'completion_tokens', 'total_tokens',
      'cached_tokens', 'reasoning_tokens',
      'prompt_tokens_details', 'completion_tokens_details',
      'estimated'
    ]
  };

  // Get fields for target format
  let fields = formatFields[targetFormat];
  
  // Use same fields for similar formats
  if (targetFormat === FORMATS.GEMINI_CLI || targetFormat === FORMATS.ANTIGRAVITY) {
    fields = formatFields[FORMATS.GEMINI];
  } else if (targetFormat === FORMATS.OPENAI_RESPONSE) {
    fields = formatFields[FORMATS.OPENAI_RESPONSES];
  } else if (!fields) {
    fields = formatFields.default;
  }

  return pickFields(fields);
}

function tokenCount(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

const TOKEN_FIELDS = [
  "prompt_tokens", "completion_tokens", "total_tokens", "cached_tokens",
  "cache_read_input_tokens", "cache_creation_input_tokens", "cache_creation_1h_input_tokens",
  "reasoning_tokens"
];

export function normalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;

  const normalized = {};
  for (const field of TOKEN_FIELDS) {
    const count = tokenCount(usage[field]);
    if (count !== undefined) normalized[field] = count;
  }
  if (!Object.keys(normalized).length) return null;

  for (const field of ["prompt_tokens_details", "completion_tokens_details"]) {
    if (usage[field] && typeof usage[field] === "object") normalized[field] = usage[field];
  }
  return normalized;
}

// Storage convention: cache reads and writes are subsets of prompt_tokens,
// and reasoning is a subset of completion_tokens. Unknown totals stay absent.
export function canonicalizeUsage(usage) {
  if (!usage || typeof usage !== "object" || Array.isArray(usage)) return null;

  const inputDetails = usage.prompt_tokens_details ?? usage.input_tokens_details;
  const outputDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
  const cached = tokenCount(usage.cached_tokens ?? inputDetails?.cached_tokens);
  const cacheRead = tokenCount(usage.cache_read_input_tokens);
  const shortWrite = tokenCount(usage.cache_creation?.ephemeral_5m_input_tokens);
  const longWrite = tokenCount(usage.cache_creation_1h_input_tokens ?? usage.cache_creation?.ephemeral_1h_input_tokens
    ?? inputDetails?.cache_creation_1h_tokens);
  const cacheWrite = tokenCount(usage.cache_creation_input_tokens ?? inputDetails?.cache_creation_tokens)
    ?? (shortWrite != null || longWrite != null ? (shortWrite ?? 0) + (longWrite ?? 0) : undefined);
  const completion = tokenCount(usage.completion_tokens ?? usage.output_tokens);
  const reasoning = tokenCount(usage.reasoning_tokens ?? outputDetails?.reasoning_tokens);
  const total = tokenCount(usage.total_tokens);

  let prompt = tokenCount(usage.prompt_tokens ?? usage.input_tokens);
  if ([prompt, completion, cached, cacheRead, cacheWrite, reasoning, total].every(count => count == null)) return null;

  // Claude reports new input separately. The cached_tokens marker also makes
  // this idempotent when a caller passes already canonical tokens.
  if (prompt != null && cached == null && (cacheRead != null ||
      (cacheWrite != null && !inputDetails))) {
    prompt += (cacheRead ?? 0) + (cacheWrite ?? 0);
  }

  return {
    ...(prompt != null && { prompt_tokens: prompt }),
    ...(completion != null && { completion_tokens: completion }),
    ...(prompt != null && completion != null
      ? { total_tokens: prompt + completion }
      : total != null && { total_tokens: total }),
    cached_tokens: cached ?? cacheRead ?? 0,
    cache_creation_input_tokens: cacheWrite ?? 0,
    ...(longWrite != null && { cache_creation_1h_input_tokens: longWrite }),
    ...(reasoning != null && { reasoning_tokens: reasoning }),
  };
}

export function hasValidUsage(usage) {
  return !!usage && [
    "prompt_tokens", "completion_tokens", "total_tokens",
    "input_tokens", "output_tokens", "promptTokenCount", "candidatesTokenCount",
  ].some(field => typeof usage[field] === "number" && usage[field] > 0);
}

export function extractUsage(chunk, eventName = chunk?.type) {
  if (!chunk || typeof chunk !== "object") return null;

  const response = chunk.message ?? chunk.response ?? chunk;
  const usage = response.usage;
  if (usage && typeof usage === "object") {
    const promptDetails = usage.prompt_tokens_details ?? usage.input_tokens_details;
    const completionDetails = usage.completion_tokens_details ?? usage.output_tokens_details;
    const isClaude = eventName === "message_start" || eventName === "message_delta" || eventName === "message"
      || (!promptDetails && !completionDetails && response.object !== "response"
        && !eventName?.startsWith?.("response.") && usage.prompt_tokens == null);
    const shortWrite = tokenCount(usage.cache_creation?.ephemeral_5m_input_tokens);
    const longWrite = tokenCount(usage.cache_creation_1h_input_tokens ?? usage.cache_creation?.ephemeral_1h_input_tokens
      ?? promptDetails?.cache_creation_1h_tokens);
    const cacheWrite = tokenCount(usage.cache_creation_input_tokens ?? promptDetails?.cache_creation_tokens)
      ?? (shortWrite != null || longWrite != null ? (shortWrite ?? 0) + (longWrite ?? 0) : undefined);
    const cached = usage.cached_tokens ?? promptDetails?.cached_tokens ?? usage.prompt_cache_hit_tokens;

    const normalized = normalizeUsage({
      prompt_tokens: usage.prompt_tokens ?? usage.input_tokens,
      completion_tokens: usage.completion_tokens ?? usage.output_tokens,
      total_tokens: usage.total_tokens,
      cached_tokens: isClaude ? cached : (cached ?? usage.cache_read_input_tokens ?? (cacheWrite != null ? 0 : undefined)),
      cache_read_input_tokens: isClaude ? usage.cache_read_input_tokens : undefined,
      cache_creation_input_tokens: cacheWrite,
      cache_creation_1h_input_tokens: longWrite,
      reasoning_tokens: usage.reasoning_tokens ?? completionDetails?.reasoning_tokens,
      prompt_tokens_details: promptDetails,
      completion_tokens_details: completionDetails,
    });
    if (normalized && usage.estimated === true) normalized.estimated = true;
    return normalized;
  }

  const gemini = chunk.usageMetadata ?? response.usageMetadata;
  if (gemini && typeof gemini === "object") {
    const candidates = tokenCount(gemini.candidatesTokenCount);
    const thoughts = tokenCount(gemini.thoughtsTokenCount);
    return normalizeUsage({
      prompt_tokens: gemini.promptTokenCount,
      completion_tokens: candidates != null ? candidates + (thoughts ?? 0) : undefined,
      total_tokens: gemini.totalTokenCount,
      cached_tokens: gemini.cachedContentTokenCount,
      reasoning_tokens: thoughts,
    });
  }

  if (chunk.done === true && (chunk.prompt_eval_count != null || chunk.eval_count != null)) {
    const prompt = tokenCount(chunk.prompt_eval_count);
    const completion = tokenCount(chunk.eval_count);
    return normalizeUsage({
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt != null && completion != null ? prompt + completion : undefined,
      cached_tokens: chunk.prompt_eval_cached_count ?? 0,
    });
  }

  return null;
}

// Stream counters are cumulative. Some Claude-compatible providers report an
// inclusive input at message_start, then replace it with new input and cache
// breakdown in message_delta.
export function mergeUsage(prev, next) {
  if (!prev || prev.estimated) return next || prev || null;
  if (!next || next.estimated) return prev;

  const merged = { ...prev };
  const hasCache = usage => usage.cache_read_input_tokens != null ||
    (usage.cached_tokens == null && usage.cache_creation_input_tokens != null);
  const replaceInput = hasCache(next) && !hasCache(prev);
  for (const [field, value] of Object.entries(next)) {
    if (typeof value === "number" && Number.isFinite(value)) {
      merged[field] = (field === "prompt_tokens" && replaceInput)
        ? value
        : Math.max(merged[field] ?? 0, value);
    } else if (value && typeof value === "object") {
      merged[field] = { ...merged[field], ...value };
    }
  }
  return merged;
}

// Observe provider events before any response translation or display estimates.
export function createUsageMeasurement() {
  let tokens = null;
  let estimatedTokens = null;
  let serviceTier;
  let resolvedModel;
  let complete = false;
  let failed = false;
  let hasGeminiUsage = false;
  let candidateTokens;
  let toolPromptTokens;

  return {
    observe(chunk, eventName = chunk?.type) {
      const response = chunk?.message ?? chunk?.response ?? chunk;
      const gemini = chunk?.usageMetadata ?? response?.usageMetadata;
      const tier = response?.service_tier ?? response?.usage?.service_tier ?? chunk?.service_tier
        ?? response?.serviceTier ?? response?.usage?.speed ?? gemini?.trafficType;
      const model = response?.modelVersion ?? response?.model ?? chunk?.modelVersion ?? chunk?.model;
      if (typeof tier === "string" && tier.trim()) serviceTier = tier;
      if (typeof model === "string" && model.trim()) resolvedModel = model;

      const extracted = extractUsage(chunk, eventName);
      const choices = Array.isArray(chunk?.choices) ? chunk.choices : null;
      const chatFinished = choices?.some(choice => !!choice?.finish_reason);
      const isChatDelta = choices?.some(choice => !!choice?.delta);
      const isChatPlaceholder = isChatDelta && !chatFinished
        && !TOKEN_FIELDS.some(field => extracted?.[field] > 0);
      if (extracted?.estimated) {
        estimatedTokens = extracted;
      } else if (extracted && !isChatPlaceholder) {
        // Claude's message_start output is provisional. Wait for a message_delta
        // before treating even a zero output count as a measurement.
        const observed = { ...extracted };
        if (eventName === "message_start") delete observed.completion_tokens;
        tokens = mergeUsage(tokens, normalizeUsage(observed));
      }
      hasGeminiUsage ||= !!gemini;
      const candidates = tokenCount(gemini?.candidatesTokenCount);
      if (candidates != null) candidateTokens = Math.max(candidateTokens ?? 0, candidates);
      const toolPrompt = tokenCount(gemini?.toolUsePromptTokenCount);
      if (toolPrompt != null) toolPromptTokens = Math.max(toolPromptTokens ?? 0, toolPrompt);

      failed ||= !!chunk?.error || eventName === "error" || eventName === "response.failed"
        || response?.status === "failed";
      complete ||= eventName === "message_stop" || eventName === "response.completed"
        || eventName === "response.done" || eventName === "response.incomplete"
        || response?.status === "completed" || response?.status === "incomplete"
        || (eventName === "message_delta" && !!chunk?.delta?.stop_reason)
        || chunk?.done === true || chatFinished
        || (choices?.length === 0 && !!extracted)
        || (Array.isArray(response?.candidates) && response.candidates.some(candidate => !!candidate?.finishReason));
      return extracted;
    },

    result({ json = false } = {}) {
      const measured = tokens && { ...tokens };
      if (measured?.prompt_tokens != null && toolPromptTokens != null) measured.prompt_tokens += toolPromptTokens;
      if (measured && candidateTokens != null) {
        measured.completion_tokens = candidateTokens + (measured.reasoning_tokens ?? 0);
      } else if (hasGeminiUsage && measured && (json || complete)) {
        // Gemini may omit candidatesTokenCount. Prefer the final total over the
        // reasoning count alone when the reported input accounts for the rest.
        const output = measured.total_tokens - measured.prompt_tokens;
        if (output >= (measured.reasoning_tokens ?? 0)) measured.completion_tokens = output;
      }
      if (!measured && estimatedTokens) {
        return { tokens: canonicalizeUsage(estimatedTokens), usageKind: "estimated", serviceTier, resolvedModel };
      }
      const usageKind = !measured ? "missing"
        : !failed && (json || complete) && measured.prompt_tokens != null && measured.completion_tokens != null
          ? "reported" : "partial";
      return { tokens: canonicalizeUsage(measured), usageKind, serviceTier, resolvedModel };
    },
  };
}

/**
 * Estimate input tokens from request body
 * Calculate total body size for more accurate estimation
 */
export function estimateInputTokens(body) {
  if (!body || typeof body !== "object") return 0;

  try {
    // Calculate total body size (includes messages, tools, system, thinking config, etc.)
    const bodyStr = JSON.stringify(body);
    const totalChars = bodyStr.length;

    // Estimate: ~4 chars per token (rough average across all tokenizers)
    return Math.ceil(totalChars / 4);
  } catch (err) {
    // Fallback if stringify fails
    return 0;
  }
}

/**
 * Estimate output tokens from content length
 */
export function estimateOutputTokens(contentLength) {
  if (!contentLength || contentLength <= 0) return 0;
  return Math.max(1, Math.floor(contentLength / 4));
}

/**
 * Format usage object based on target format
 * @param {number} inputTokens - Input/prompt tokens
 * @param {number} outputTokens - Output/completion tokens
 * @param {string} targetFormat - Target format from FORMATS
 */
export function formatUsage(inputTokens, outputTokens, targetFormat) {
  // Claude format uses input_tokens/output_tokens
  if (targetFormat === FORMATS.CLAUDE) {
    return addBufferToUsage({ 
      input_tokens: inputTokens, 
      output_tokens: outputTokens, 
      estimated: true 
    });
  }

  // Default: OpenAI format (works for openai, gemini, responses, etc.)
  return addBufferToUsage({
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: inputTokens + outputTokens,
    estimated: true
  });
}

/**
 * Estimate full usage when provider doesn't return it
 * @param {object} body - Request body for input token estimation
 * @param {number} contentLength - Content length for output token estimation
 * @param {string} targetFormat - Target format from FORMATS constant
 */
export function estimateUsage(body, contentLength, targetFormat = FORMATS.OPENAI) {
  return formatUsage(
    estimateInputTokens(body),
    estimateOutputTokens(contentLength),
    targetFormat
  );
}

/**
 * Log usage with cache info (green color)
 */
export function logUsage(provider, usage, model = null, connectionId = null, apiKey = null) {
  if (!usage || typeof usage !== "object") return;

  // Console output moved to the unified "📊 done" line (streamingHandler). Kept as
  // a no-op hook so callers stay unchanged; usage persistence happens via saveUsageStats.
  if (!DEBUG_USAGE) return;

  const p = provider?.toUpperCase() || "UNKNOWN";

  // Support both formats:
  // - OpenAI: prompt_tokens, completion_tokens
  // - Claude: input_tokens, output_tokens
  const inTokens = usage?.prompt_tokens || usage?.input_tokens || 0;
  const outTokens = usage?.completion_tokens || usage?.output_tokens || 0;
  const accountPrefix = connectionId ? connectionId.slice(0, 8) + "..." : "unknown";

  let msg = `[${getTimeString()}] 📊 ${COLORS.green}[USAGE] ${p} | in=${inTokens} | out=${outTokens} | account=${accountPrefix}${COLORS.reset}`;

  // Add estimated flag if present
  if (usage.estimated) {
    msg += ` ${COLORS.yellow}(estimated)${COLORS.reset}`;
  }

  // Add cache info if present (unified from different formats)
  const cacheRead = usage.cache_read_input_tokens || usage.cached_tokens || usage.prompt_tokens_details?.cached_tokens;
  if (cacheRead) msg += ` | cache_read=${cacheRead}`;

  const cacheCreation = usage.cache_creation_input_tokens;
  if (cacheCreation) msg += ` | cache_create=${cacheCreation}`;

  const reasoning = usage.reasoning_tokens;
  if (reasoning) msg += ` | reasoning=${reasoning}`;

  console.log(msg);
}
