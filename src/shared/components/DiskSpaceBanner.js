"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { LOG_RETENTION_INTERVAL_MS } from "@/shared/constants/logStorage";

function formatBytes(bytes) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let unit = 0;
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024;
    unit++;
  }
  return `${bytes.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units[unit]}`;
}

export default function DiskSpaceBanner() {
  const [space, setSpace] = useState(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer;
    async function poll() {
      try {
        const res = await fetch("/api/settings/database/disk-space", {
          cache: "no-store", signal: controller.signal,
        });
        const data = res.ok ? await res.json() : null;
        if (!controller.signal.aborted) setSpace(data);
      } catch {
        // A failed status request should not interrupt the dashboard.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, LOG_RETENTION_INTERVAL_MS);
      }
    }
    poll();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);

  const critical = space?.level === "critical";
  const warning = critical ? "Disk space is critically low." : space?.level === "warn" ? "Disk space is low." : "";
  return (
    <>
      <span role="status" className="sr-only">{warning}</span>
      {warning && (
        <div className={`flex flex-wrap items-center gap-x-3 gap-y-1 border px-6 py-2 text-[13px] ${
          critical ? "border-danger/40 bg-danger/10" : "banner-amber"
        }`}>
          <p className="flex items-center gap-2">
            <span aria-hidden="true" className={`material-symbols-outlined text-[18px] ${critical ? "text-danger" : "text-warning"}`}>
              warning
            </span>
            <span>
              <strong>{warning}</strong>
              {` ${formatBytes(space.freeBytes)} free · Database: ${formatBytes(space.dbBytes)}.`}
            </span>
          </p>
          <Link href="/dashboard/profile#retention-days" className="font-medium underline">
            Lower log retention
          </Link>
        </div>
      )}
    </>
  );
}
