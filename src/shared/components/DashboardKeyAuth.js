"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import Modal from "./Modal";
import Button from "./Button";
import Input from "./Input";

const DashboardKeyAuth = createContext(action => action());
export const useDashboardKeyAuth = () => useContext(DashboardKeyAuth);

export default function DashboardKeyAuthProvider({ children }) {
  const [prompt, setPrompt] = useState(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const waiting = useRef(null);

  const ask = useCallback(detail => {
    if (waiting.current) return Promise.resolve(false);
    setError("");
    setPrompt(detail);
    return new Promise(resolve => { waiting.current = resolve; });
  }, []);

  const finish = (verified) => {
    waiting.current?.(verified);
    waiting.current = null;
    setPrompt(null);
    setBusy(false);
  };

  useEffect(() => () => {
    waiting.current?.(false);
    waiting.current = null;
  }, []);

  const withStepUp = useCallback(async action => {
    const response = await action();
    if (![401, 403].includes(response.status)) return response;
    const detail = await response.clone().json().catch(() => null);
    if (detail?.code !== "reauth_required" && detail?.code !== "sign_in_required" && response.status !== 401) return response;
    const verified = await ask(detail?.code ? detail : { code: "sign_in_required" });
    // Authorization denied the first attempt before executing the action.
    return verified ? action() : response;
  }, [ask]);

  const submit = async (event) => {
    event.preventDefault();
    if (busy) return;
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setError("");
    try {
      const password = fields.get("password");
      const response = password === null
        ? await fetch("/api/auth/reauth", { cache: "no-store" })
        : await fetch("/api/auth/reauth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ password, code: fields.get("code") || undefined }),
        });
      if (response.ok) {
        finish(true);
        return;
      }
      const detail = await response.json().catch(() => ({}));
      if (detail.code === "sign_in_required") setPrompt(detail);
      else if (detail.requiresFactor) setPrompt(current => ({ ...current, requiresFactor: true }));
      setError(password === null && detail.code === "reauth_required"
        ? "Complete verification at your identity provider, then continue."
        : detail.error || "Could not verify your identity.");
    } catch {
      setError("Could not verify your identity.");
    } finally {
      setBusy(false);
    }
  };

  const sso = prompt?.method === "oidc" || prompt?.method === "saml";
  const signIn = prompt?.code === "sign_in_required";

  return (
    <DashboardKeyAuth.Provider value={withStepUp}>
      {children}
      {prompt && (
        <Modal isOpen title="Verify your identity" closeOnOverlay={false} onClose={() => !busy && finish(false)}>
          {signIn ? (
            <div className="space-y-3">
              <p>Sign in as an administrator to manage API keys.</p>
              <a className="text-primary underline" href="/login?verify=1">Sign in</a>
            </div>
          ) : (
            <form onSubmit={submit} method="post" className="space-y-4">
              {sso ? (
                <>
                  <p>Verify your identity in a new tab using the same account. Return here when verification is complete.</p>
                  <a className="text-primary underline" href={`/api/auth/${prompt.method}/start?reauth=1`} target="_blank"
                    rel="noreferrer">Verify with your identity provider</a>
                </>
              ) : (
                <>
                  <Input name="password" type="password" label="Dashboard password" autoComplete="current-password" autoFocus required />
                  {prompt.requiresFactor && <Input name="code" label="Authenticator or recovery code" autoComplete="one-time-code" required />}
                </>
              )}
              {error && <p role="alert" className="text-sm text-danger">{error}</p>}
              <Button type="submit" loading={busy}>{sso ? "Continue" : "Verify"}</Button>
            </form>
          )}
        </Modal>
      )}
    </DashboardKeyAuth.Provider>
  );
}
