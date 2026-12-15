"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import Button from "@/shared/components/Button";
import Card from "@/shared/components/Card";
import { getProviderStorageAlias } from "@/shared/constants/providers.js";
import { translate, useTf } from "@/i18n/runtime";

const endpoint = "/api/models/discovery";

export default function ModelDiscoveryPanel() {
  const tf = useTf();
  const [data, setData] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    fetch(endpoint, { cache: "no-store", signal: controller.signal })
      .then(res => {
        if (!res.ok) throw new Error();
        return res.json();
      })
      .then(result => {
        if (!controller.signal.aborted) setData(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setMessage(translate("Could not load model discovery status"));
      });
    return () => controller.abort();
  }, []);

  const runNow = async () => {
    if (pending) return;
    setPending(true);
    setMessage(translate("Checking connected providers…"));
    try {
      const res = await fetch(endpoint, { method: "POST" });
      const result = await res.json();
      if (!res.ok) {
        setMessage(translate(result.error || "Model discovery failed"));
        return;
      }
      setData(result);
      setMessage(tf("Discovery finished. Models added: {count}.", { count: result.added ?? 0 }));
    } catch {
      setMessage(translate("Model discovery failed"));
    } finally {
      setPending(false);
    }
  };

  const failed = Object.values(data?.providers ?? {}).filter(({ status }) => status === "error").length;
  const recent = data?.recentAdditions?.slice(0, 5) ?? [];
  return (
    <Card>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-[14px] font-medium text-text-main">{translate("Auto-discovered models")}</h2>
          <p className="mt-0.5 text-[12.5px] text-text-muted">
            {data?.lastRun
              ? tf("Last checked {when}", { when: new Date(data.lastRun).toLocaleString() })
              : translate("Checks connected providers for new chat models.")}
            {data?.scheduled === false && ` · ${translate("Scheduled discovery is off")}`}
            {failed > 0 && ` · ${tf("Providers that could not be checked: {count}", { count: failed })}`}
            {data?.lastError && ` · ${translate(data.lastError)}`}
          </p>
          <p role="status" className="text-[12px] text-text-muted">{message}</p>
        </div>
        <Button type="button" variant="secondary" onClick={runNow} aria-disabled={pending}>
          {translate("Run discovery now")}
        </Button>
      </div>
      {recent.length > 0 && (
        <ul role="list" className="mt-2 space-y-1 break-all text-[12px] text-text-muted">
          {recent.map(({ provider, id, at }) => (
            <li key={`${provider}/${id}`}>
              <Link href={`/dashboard/providers/${encodeURIComponent(provider)}`} className="font-mono underline">
                {getProviderStorageAlias(provider)}/{id}
              </Link>
              {" · "}<time dateTime={new Date(at).toISOString()}>{new Date(at).toLocaleDateString()}</time>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
