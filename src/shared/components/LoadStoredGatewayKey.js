"use client";

import { useEffect, useState } from "react";
import { useDashboardKeyAuth } from "./DashboardKeyAuth";
import Button from "./Button";

async function listActiveKeys() {
  const res = await fetch("/api/keys", { cache: "no-store" });
  if (!res.ok) throw new Error("Could not load the API key list.");
  const data = await res.json();
  return (data.keys ?? []).filter(key => key.isActive !== false && (!key.expiresAt || Date.parse(key.expiresAt) > Date.now()));
}

export default function LoadStoredGatewayKey({ onLoaded, choose = false }) {
  const withStepUp = useDashboardKeyAuth();
  const [keys, setKeys] = useState([]);
  const [selected, setSelected] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (!choose) return;
    let active = true;
    listActiveKeys().then(list => { if (active) setKeys(list); },
      error => { if (active) setError(error.message); });
    return () => { active = false; };
  }, [choose]);

  const load = async () => {
    setBusy(true);
    setError("");
    try {
      const metadata = choose ? keys.find(key => key.id === (selected || keys[0]?.id)) : (await listActiveKeys())[0];
      if (!metadata) throw new Error("No active gateway key is available. Create one in Endpoint & Key.");
      const res = await withStepUp(() => fetch(`/api/keys/${encodeURIComponent(metadata.id)}/reveal`, { method: "POST" }));
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.key) throw new Error(data.error || "Could not load the gateway key.");
      onLoaded({ ...metadata, key: data.key, keyVersion: data.keyVersion });
    } catch (error) {
      setError(error.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-wrap items-center gap-2">
      {choose && keys.length > 0 && (
        <select className="min-w-0 rounded-md border border-border bg-surface px-2 py-1 text-sm"
          aria-label="Stored gateway key" value={selected || keys[0].id} disabled={busy} onChange={e => setSelected(e.target.value)}>
          {keys.map(key => <option key={key.id} value={key.id}>{key.name}</option>)}
        </select>
      )}
      <Button type="button" size="sm" variant="secondary" onClick={load} loading={busy}>Load stored gateway key</Button>
      {error && <p role="alert" className="w-full text-xs text-danger">{error}</p>}
    </div>
  );
}
