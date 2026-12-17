import ingress from "../../../public-ingress.cjs";
import { hasTrustedPeerHeaders } from "@/lib/auth/trustedPeer.js";
import { BUDGET_ENDPOINT, budgetEndpoint } from "@/shared/utils/keyBudget.js";
import { jsonBodyLimit } from "./jsonBodyLimits.js";

const caps = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

export function isPublicRequest(request) {
  return !!process.env.PROXYROUTE_PUBLIC_HOST && hasTrustedPeerHeaders(request) &&
    request.headers.get("x-pr-via-proxy") === "1";
}

export function chatBodyLimit(request) {
  const limit = jsonBodyLimit("chat");
  return isPublicRequest(request) && ingress.activePolicy().bodyMiB ? Math.min(limit, ingress.activePolicy().bodyMiB * 1024 ** 2) : limit;
}

// Metered clients must still supply a cap themselves for the ledger reservation.
export function publicOutputPolicy(request, body, metered = false) {
  if (!isPublicRequest(request)) return {};
  const policy = ingress.activePolicy();
  if (!policy.defaultOutput && !policy.maxOutput) return {};
  const endpoint = budgetEndpoint(new URL(request.url).pathname);
  if (!endpoint || !body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "Expected a public text generation request" };
  }
  const primary = endpoint === BUDGET_ENDPOINT.RESPONSES ? "max_output_tokens" : "max_tokens";
  const supplied = caps.filter(field => Object.hasOwn(body, field));
  if (!policy.maxOutput) {
    if (!metered && !supplied.length && !body.generationConfig && !body.generation_config) body[primary] = policy.defaultOutput;
    return {};
  }
  const field = supplied[0] ?? primary;
  if (supplied.length > 1 || (field !== primary &&
      !(endpoint === BUDGET_ENDPOINT.CHAT && field === "max_completion_tokens" && !metered))) {
    return { error: "Use a single output limit: " + primary };
  }
  if ((body.n !== undefined && body.n !== 1) || (body.best_of !== undefined && body.best_of !== 1) ||
      body.generationConfig !== undefined || body.generation_config !== undefined || body.background === true) {
    return { error: "Public API requests support one foreground generation only" };
  }
  if (!supplied.length && !metered) {
    body[field] = policy.defaultOutput || policy.maxOutput;
  }
  const limit = body[field];
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > policy.maxOutput) {
    return { error: field + " must be a positive integer up to " + policy.maxOutput };
  }
  return { limit };
}
