import { request } from "node:http";
import { Readable } from "node:stream";

export const isBrokerKey = value => typeof value === "string" && value.startsWith("broker:");

export async function brokerFetch(reference, target, body, signal) {
  const socketPath = process.env.PROXYROUTE_BROKER_SOCKET;
  if (!socketPath?.startsWith("/") || !/^broker:[a-zA-Z0-9_-]{1,64}$/.test(reference)) {
    throw new Error("Invalid credential broker settings");
  }
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: "/" + reference.slice(7), method: body ? "POST" : "GET",
      signal, agent: false, headers: { "x-provider-target": target, "content-type": "application/json" },
    }, res => {
      const headers = { "content-type": res.headers["content-type"] || "application/json" };
      resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers }));
    });
    req.on("error", () => reject(signal?.aborted ? signal.reason : new Error("Credential broker unavailable")));
    req.end(body);
  });
}

export async function brokerModels(reference, node) {
  const path = node.apiType === "responses" ? "/responses" : "/chat/completions";
  const res = await brokerFetch(reference, node.baseUrl.replace(/\/$/, "") + path, null, AbortSignal.timeout(5000));
  if (!res.ok) throw new Error("Unavailable broker configuration");
  return res.json();
}

export async function checkBroker(reference, node) {
  try {
    await brokerModels(reference, node);
    return { valid: true };
  } catch {
    return { valid: false, error: "Check the credential broker, reference and target URL." };
  }
}
