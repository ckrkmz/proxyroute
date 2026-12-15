"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const isMac = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.userAgentData?.platform || navigator.platform || "");

/** "⌘" on Apple platforms, "Ctrl" elsewhere (server render assumes ⌘). */
export function useModKey() {
  return useSyncExternalStore(subscribe, () => (isMac() ? "⌘" : "Ctrl"), () => "⌘");
}
