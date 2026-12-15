"use client";

import { useEffect, useState } from "react";
import { AI_PROVIDERS } from "@/shared/constants/providers";

/**
 * Maps provider ids to display names. Built-in providers resolve from the
 * static registry; custom nodes (openai-compatible-<uuid>) are looked up from
 * /api/provider-nodes so the UI never shows the raw generated id.
 */
export function useProviderNodeNames() {
  const [nodeNames, setNodeNames] = useState({});

  useEffect(() => {
    let alive = true;
    fetch("/api/provider-nodes", { cache: "no-store" })
      .then((res) => (res.ok ? res.json() : { nodes: [] }))
      .then((data) => {
        if (!alive) return;
        const map = {};
        for (const node of data.nodes || []) if (node?.id && node?.name) map[node.id] = node.name;
        setNodeNames(map);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  return (providerId) => AI_PROVIDERS[providerId]?.name || nodeNames[providerId] || providerId;
}
