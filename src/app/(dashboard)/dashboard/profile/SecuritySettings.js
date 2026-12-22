"use client";

import { useEffect, useState } from "react";
import { Button, Input } from "@/shared/components";
import { SettingsCard } from "./SessionSettings";
import { useDashboardKeyAuth } from "@/shared/components/DashboardKeyAuth";

const labels = {
  defaultOutput: "Default output (tokens)", maxOutput: "Maximum output (tokens)",
  bodyMiB: "Request size (MiB)", seconds: "Total duration (seconds)",
  rate: "Requests / second", ipRate: "Requests / second per IP",
  slots: "Concurrent requests", ipSlots: "Concurrent requests per IP",
};

async function security(body, authorize = send => send()) {
  const res = await authorize(() => fetch("/api/settings/security", body ? {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  } : { cache: "no-store" }));
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "Could not access security settings.");
  return data;
}

export default function SecuritySettings() {
  const authorize = useDashboardKeyAuth();
  const [data, setData] = useState(null);
  const [pending, setPending] = useState(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState({});
  useEffect(() => {
    let live = true;
    security().then(result => { if (live) setData(result); })
      .catch(err => { if (live) setNotice({ auth: err.message }); });
    return () => { live = false; };
  }, []);

  async function submit(event, action) {
    event.preventDefault();
    const form = event.currentTarget;
    const section = action === "policy" ? "policy" : "auth";
    const values = section === "policy" ? { policy: data.policy } : Object.fromEntries(new FormData(form));
    setBusy(true);
    setNotice({});
    try {
      const result = await security({ action, ...values }, action === "policy" ? authorize : undefined);
      if (result.signIn) {
        setPending(null);
        window.location.replace("/login");
      } else if (action === "setup") {
        setPending(result);
      } else {
        setNotice({ policy: "Public API settings saved." });
      }
    } catch (err) {
      setNotice({ [section]: err.message });
    } finally {
      if (section === "auth") form.reset();
      setBusy(false);
    }
  }

  if (!data) return <p role="status" className="text-sm text-text-muted">{notice.auth || "Loading security settings..."}</p>;
  const { policy, enabled } = data;
  const change = patch => { setData({ ...data, policy: { ...policy, ...patch } }); setNotice({}); };
  return <>
    <SettingsCard icon="phonelink_lock" title="Two-step verification">
      <p className="mb-3 text-[13px] text-text-muted">
        {enabled ? "On. Recovery codes left: " + data.remaining + ". " : "Off. "}
        Protects password sign-in. Manage SSO verification with your identity provider.
      </p>
      {!data.login ? <p>Enable dashboard login first.</p> :
        <form className="grid gap-3" onSubmit={e => submit(e, enabled ? "disable" : pending ? "enable" : "setup")}>
          {!pending && <Input id="factor-password" name="password" type="password" autoComplete="current-password" label="Current password" required />}
          {pending && <div className="rounded-lg bg-surface-2 p-4 text-sm">
            <p>Enter this setup key in your authenticator app within 10 minutes:</p>
            <code className="my-2 block break-all select-all">{pending.secret}</code>
            <p>Store these single-use recovery codes offline. They will only appear once.</p>
            <div className="my-3 grid gap-1 sm:grid-cols-2">
              {pending.codes.map(code => <code className="break-all" key={code}>{code}</code>)}
            </div>
            <p>Verification signs everyone out. Use the next code to sign in.</p>
          </div>}
          {(pending || enabled) && <Input id="factor-code" name="code" autoComplete="one-time-code"
            label={enabled ? "Authenticator or recovery code" : "Six-digit authenticator code"} required />}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" disabled={busy} variant={enabled ? "danger" : "primary"}>
              {enabled ? "Disable and sign out" : pending ? "Verify and sign out" : "Set up authenticator"}
            </Button>
            {pending && <Button type="button" variant="secondary" disabled={busy} onClick={() => setPending(null)}>Cancel</Button>}
          </div>
          <p role="status" className="text-sm text-text-muted">{notice.auth}</p>
        </form>}
    </SettingsCard>
    <SettingsCard icon="public" title="Public API">
      <p className="mb-3 text-[13px] text-text-muted">
        {data.host || "No public host configured. These settings apply once you configure HTTPS and PROXYROUTE_PUBLIC_HOST."}
      </p>
      <form className="grid gap-4" onSubmit={e => submit(e, "policy")}>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={policy.enabled} onChange={e => change({ enabled: e.target.checked })} />
          Accept public requests
        </label>
        <p className="text-[13px] text-text-muted">
          A blank field turns that limit off. Individual key budgets and quotas still apply.
          A maximum also sets the output when the client omits it and no default is set.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          {Object.entries(labels).map(([key, label]) =>
            <Input key={key} id={"public-" + key} label={label} type="number" min="0" max={data.bounds[key]}
              placeholder="Off" value={policy[key] || ""} onChange={e => change({ [key]: Number(e.target.value) })}
              disabled={key === "seconds" && !!data.timeoutOverride} />)}
        </div>
        {data.timeoutOverride && <p className="text-sm">Server override: PROXYROUTE_PUBLIC_TIMEOUT_SECONDS={data.timeoutOverride}</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" disabled={busy}>Save public API settings</Button>
          <Button type="button" variant="secondary" disabled={busy}
            onClick={() => change({ ...data.defaults, enabled: policy.enabled })}>Use recommended limits</Button>
          <Button type="button" variant="secondary" disabled={busy}
            onClick={() => change(Object.fromEntries(Object.keys(labels).map(k => [k, 0])))}>Clear limits</Button>
        </div>
        <p role="status" className="text-sm text-text-muted">{notice.policy}</p>
      </form>
    </SettingsCard>
  </>;
}
