import { request } from "node:http";
import { Readable } from "node:stream";
import { BROKER_API_PATHS, BROKER_MODEL_LOOKUP_TIMEOUT_MS, BROKER_PROVIDER_TYPE, BROKER_REFERENCE, BROKER_REFERENCE_PREFIX } from "../config/credentialBroker.js";

export const BROKER_BINDING_ERROR = "Check the credential broker, reference and target URL.";
export const isBrokerKey = value => typeof value === "string" && BROKER_REFERENCE_PREFIX.test(value);

export function supportsBrokerProvider(provider) {
  return typeof provider === "string" && BROKER_PROVIDER_TYPE.test(provider);
}

// Use the configured node only. Registry defaults, runtime transport overrides,
// query parameters, and inline URL credentials cannot select a broker target.
export function brokerTarget(node, provider = node?.type || "openai-compatible") {
  if (!supportsBrokerProvider(provider) || typeof node?.baseUrl !== "string") {
    throw new Error(BROKER_BINDING_ERROR);
  }
  try {
    const base = new URL(node.baseUrl.trim());
    if (base.protocol !== "https:" || base.username || base.password || /[?#]/.test(base.href)) {
      throw new Error();
    }
    const anthropic = provider.startsWith("anthropic-compatible");
    const apiType = node.apiType ?? (provider.includes("responses") ? "responses" : "chat");
    if (!anthropic && apiType !== "chat" && apiType !== "responses") throw new Error();
    const path = BROKER_API_PATHS[anthropic ? "messages" : apiType];
    const pathname = base.pathname.replace(/\/$/, "");
    base.pathname = anthropic && pathname.endsWith(path) ? pathname : pathname + path;
    return base.href;
  } catch {
    throw new Error(BROKER_BINDING_ERROR);
  }
}

export function validBrokerConnection(reference, node, provider) {
  try {
    return typeof reference === "string" && BROKER_REFERENCE.test(reference) && !!brokerTarget(node, provider);
  } catch {
    return false;
  }
}

export async function brokerFetch(reference, target, body, signal) {
  const socketPath = process.env.PROXYROUTE_BROKER_SOCKET;
  if (!socketPath?.startsWith("/") || typeof reference !== "string" || !BROKER_REFERENCE.test(reference)) {
    throw new Error(BROKER_BINDING_ERROR);
  }
  return new Promise((resolve, reject) => {
    const unavailable = () => reject(signal?.aborted ? signal.reason : new Error("Credential broker unavailable"));
    try {
      const req = request({
        socketPath, path: "/" + reference.slice(7), method: body == null ? "GET" : "POST",
        signal, agent: false, headers: { "x-provider-target": target, "content-type": "application/json" },
      }, res => {
        const type = res.headers["content-type"];
        const status = res.statusCode;
        if ((status !== 200 && !(status >= 400 && status <= 599)) ||
            (type !== "application/json" && type !== "text/event-stream")) {
          res.destroy();
          return unavailable();
        }
        resolve(new Response(Readable.toWeb(res), {
          status, headers: { "content-type": type, "cache-control": "no-store" },
        }));
      });
      req.on("error", unavailable);
      req.end(body);
    } catch { unavailable(); }
  });
}

export async function brokerModels(reference, node, { provider, signal } = {}) {
  const timeout = AbortSignal.timeout(BROKER_MODEL_LOOKUP_TIMEOUT_MS);
  const res = await brokerFetch(reference, brokerTarget(node, provider), null, signal ? AbortSignal.any([signal, timeout]) : timeout);
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new Error(BROKER_BINDING_ERROR);
  }
  const models = await res.json();
  if (!Array.isArray(models) || !models.length || !models.every(model => typeof model === "string" && model.length > 0)) {
    throw new Error(BROKER_BINDING_ERROR);
  }
  return models;
}

export async function checkBroker(reference, node, { provider, model, signal } = {}) {
  try {
    const models = await brokerModels(reference, node, { provider, signal });
    if (model && !models.includes(model)) return { valid: false, error: "Model is outside the credential broker binding." };
    return { valid: true };
  } catch {
    return { valid: false, error: BROKER_BINDING_ERROR };
  }
}
