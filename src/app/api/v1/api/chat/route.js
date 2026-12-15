import { HTTP_STATUS } from "open-sse/config/runtimeConfig.js";
import { inferenceRoute } from "@/lib/observability/inferenceRoute.js";
import { handleChat } from "@/sse/handlers/chat.js";
import { initTranslators } from "open-sse/translator/index.js";
import { transformToOllama } from "open-sse/utils/ollamaTransform.js";

let initialized = false;

async function ensureInitialized() {
  if (!initialized) {
    await initTranslators();
    initialized = true;
  }
}

export async function OPTIONS() {
  return new Response(null, {
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "*"
    }
  });
}

export const POST = inferenceRoute(dispatchPost);

async function dispatchPost(request) {
  await ensureInitialized();

  let modelName = "llama3.2";
  const response = await handleChat(request, null, {
    onModel: (model) => { if (model) modelName = model; },
  });
  return response.status === HTTP_STATUS.PAYLOAD_TOO_LARGE ? response : transformToOllama(response, modelName);
}
