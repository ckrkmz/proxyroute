"use client";

import { useEffect } from "react";

export default function DashboardSessionActivity() {
  useEffect(() => {
    let lastSent = 0;
    let mounted = true;
    const record = (event) => {
      if (!event?.isTrusted || document.hidden || Date.now() - lastSent < 10_000) return;
      lastSent = Date.now();
      fetch("/api/auth/activity", { method: "POST", cache: "no-store" }).then(response => {
        if (mounted && response.status === 401) window.location.replace("/login?error=session_expired");
      }).catch(() => {});
    };

    for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
      window.addEventListener(type, record, { passive: true, capture: true });
    }
    return () => {
      mounted = false;
      for (const type of ["pointerdown", "keydown", "wheel", "touchstart"]) {
        window.removeEventListener(type, record, true);
      }
    };
  }, []);
  return null;
}
