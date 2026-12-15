import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  oauthCallbackTargets,
  parseOAuthCallback,
  readOAuthPopupMessage,
} from "../../src/shared/utils/oauthCallbackMessage.js";

const state = "current-attempt";
const popup = {};
const origin = "http://127.0.0.1:20128";
const redirectUri = "http://localhost:20128/callback";
const context = { origin, popup, state, redirectUri };
const data = { state, code: "provider-response" };
const event = { source: popup, origin, data: { type: "oauth_callback", data } };

describe("provider OAuth callback", () => {
  it("receives a callback from the opened popup at the dashboard or exact redirect origin", () => {
    expect(readOAuthPopupMessage(event, context)).toMatchObject(data);
    expect(readOAuthPopupMessage({ ...event, origin: new URL(redirectUri).origin }, context)).toMatchObject(data);
    expect(oauthCallbackTargets(redirectUri)).toEqual([new URL(redirectUri).origin, origin]);
    expect(oauthCallbackTargets("https://dashboard.example.test/callback")).toEqual(["https://dashboard.example.test"]);
  });

  it("checks popup identity, exact origin, message shape and state", () => {
    for (const message of [
      { ...event, source: {} },
      { ...event, source: null },
      { ...event, origin: "null" },
      { ...event, origin: "http://localhost:20129" },
      { ...event, origin: "https://localhost.example.test" },
      { ...event, data: { type: "oauth_callback" } },
      { ...event, data: { type: "unrelated", data } },
    ]) {
      expect(readOAuthPopupMessage(message, context)).toBeNull();
    }
    expect(readOAuthPopupMessage(event, { ...context, popup: null })).toBeNull();
    for (const callback of [
      null, { code: data.code }, { ...data, state: "old-attempt" }, { ...data, token: "ambiguous" },
      { ...data, code: {} }, { state }, { ...data, errorDescription: [] },
    ]) {
      expect(parseOAuthCallback(callback, state)).toBeNull();
    }
  });

  it("binds browser exchange proof to the server-authorized attempt and dashboard session", async () => {
    vi.stubEnv("JWT_SECRET", randomBytes(32).toString("hex"));
    try {
      const { createProviderCallbackProof, verifyProviderCallbackProof } = await import("@/lib/auth/dashboardSession");
      const request = { cookies: { get: () => ({ value: "session-one" }) } };
      const flow = { provider: "kimchi", state, redirectUri, codeVerifier: "verifier-fixture" };
      const proof = await createProviderCallbackProof(request, flow);
      expect(await verifyProviderCallbackProof(request, proof, flow)).toBe(true);
      for (const changes of [
        { provider: "codex" }, { state: "old-attempt" }, { redirectUri: origin }, { codeVerifier: "different" },
      ]) {
        expect(await verifyProviderCallbackProof(request, proof, { ...flow, ...changes })).toBe(false);
      }
      expect(await verifyProviderCallbackProof({}, proof, flow)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
