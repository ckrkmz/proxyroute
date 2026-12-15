"use client";

import { create } from "zustand";
import { persist } from "zustand/middleware";

// App-shell UI state: command palette + sidebar collapse (collapse persists per browser).
export const useUiStore = create(
  persist(
    (set) => ({
      paletteOpen: false,
      sidebarCollapsed: false,
      openPalette: () => set({ paletteOpen: true }),
      closePalette: () => set({ paletteOpen: false }),
      togglePalette: () => set((s) => ({ paletteOpen: !s.paletteOpen })),
      toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),
    }),
    {
      name: "pr-ui",
      partialize: (s) => ({ sidebarCollapsed: s.sidebarCollapsed }),
    },
  ),
);
