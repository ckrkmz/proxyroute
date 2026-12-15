"use client";

import { useState, useEffect } from "react";
import { usePathname } from "next/navigation";
import { useNotificationStore } from "@/store/notificationStore";
import { DashboardRoleProvider, useDashboardRole } from "@/shared/hooks/useDashboardRole";
import ViewerPage from "../viewer/ViewerPage";
import { viewerPage, viewerPages } from "../viewer/routes";
import Sidebar from "../Sidebar";
import Header from "../Header";
import ViewerBanner from "../ViewerBanner";
import DiskSpaceBanner from "../DiskSpaceBanner";

const viewerHrefs = Object.keys(viewerPages);

function getToastStyle(type) {
  if (type === "success") {
    return {
      wrapper: "border-green-500/30 bg-green-500/10 text-green-600 dark:text-green-400",
      icon: "check_circle",
    };
  }
  if (type === "error") {
    return {
      wrapper: "border-red-500/30 bg-red-500/10 text-red-600 dark:text-red-400",
      icon: "error",
    };
  }
  if (type === "warning") {
    return {
      wrapper: "border-amber-500/30 bg-amber-500/10 text-amber-600 dark:text-amber-400",
      icon: "warning",
    };
  }
  return {
    wrapper: "border-blue-500/30 bg-blue-500/10 text-blue-600 dark:text-blue-400",
    icon: "info",
  };
}

export default function DashboardLayout({ children, role }) {
  return (
    <DashboardRoleProvider serverRole={role}>
      <DashboardShell>{children}</DashboardShell>
    </DashboardRoleProvider>
  );
}

function DashboardShell({ children }) {
  const { role, loading } = useDashboardRole();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const pathname = usePathname();
  const notifications = useNotificationStore((state) => state.notifications);
  const removeNotification = useNotificationStore((state) => state.removeNotification);

  // Preload heavy usage charts in background when browser is idle
  useEffect(() => {
    if (role !== "admin") return;
    const preload = () => {
      import("@/shared/components/UsageStats").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/UsageChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/ProviderBarChart").catch(() => {});
      import("@/app/(dashboard)/dashboard/usage/components/TopModelsChart").catch(() => {});
    };
    if (typeof window !== "undefined") {
      if ("requestIdleCallback" in window) {
        const id = window.requestIdleCallback(preload, { timeout: 4000 });
        return () => window.cancelIdleCallback(id);
      }
      const timer = setTimeout(preload, 2500);
      return () => clearTimeout(timer);
    }
  }, [role]);

  if (!role) {
    return loading ? <ShellSkeleton /> : (
      <div className="flex h-screen items-center justify-center bg-bg">
        <div className="flex flex-col items-center gap-3 text-center">
          <span className="flex size-10 items-center justify-center rounded-[10px] border border-border bg-surface text-rose-400">
            <span className="material-symbols-outlined text-[20px]">lock</span>
          </span>
          <p role="status" className="text-[13px] text-text-muted">Could not verify dashboard session</p>
          <a href="/login" className="h-8 rounded-[8px] bg-brand-500 px-3 text-[13px] font-medium leading-8 text-white hover:bg-brand-400">
            Sign in again
          </a>
        </div>
      </div>
    );
  }
  const isChat = pathname === "/dashboard/basic-chat";
  const allowedHrefs = role === "admin" ? undefined : viewerHrefs;
  return (
    <div className="flex h-screen w-full overflow-hidden bg-bg">
      <div className="fixed top-4 right-4 z-[80] flex w-[min(92vw,380px)] flex-col gap-2">
        {notifications.map((n) => {
          const style = getToastStyle(n.type);
          return (
            <div
              key={n.id}
              className={`rounded-[10px] border bg-surface px-3 py-2 shadow-[var(--shadow-elev)] ${style.wrapper}`}
            >
              <div className="flex items-start gap-2">
                <span className="material-symbols-outlined text-[18px] leading-5">{style.icon}</span>
                <div className="min-w-0 flex-1">
                  {n.title ? <p className="text-xs font-semibold mb-0.5">{n.title}</p> : null}
                  <p className="text-xs whitespace-pre-wrap break-words">{n.message}</p>
                </div>
                {n.dismissible ? (
                  <button
                    type="button"
                    onClick={() => removeNotification(n.id)}
                    className="text-current/70 hover:text-current"
                    aria-label="Dismiss notification"
                  >
                    <span className="material-symbols-outlined text-[16px]">close</span>
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
      </div>
      {/* Mobile sidebar overlay */}
      {sidebarOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/50 backdrop-blur-[1px] lg:hidden"
          onClick={() => setSidebarOpen(false)}
        />
      )}

      {/* Sidebar - Desktop */}
      <div className="hidden lg:flex">
        <Sidebar allowedHrefs={allowedHrefs} />
      </div>

      {/* Sidebar - Mobile */}
      <div
        className={`fixed inset-y-0 left-0 z-50 transform lg:hidden transition-transform duration-300 ease-in-out ${
          sidebarOpen ? "translate-x-0" : "-translate-x-full"
        }`}
      >
        <Sidebar allowedHrefs={allowedHrefs} onClose={() => setSidebarOpen(false)} />
      </div>

      {/* Main content */}
      <main className="flex flex-col flex-1 h-full min-w-0 relative bg-bg isolate">
        <ViewerBanner role={role} />
        {role === "admin" && <DiskSpaceBanner />}
        <Header key={pathname} onMenuClick={() => setSidebarOpen(true)} />
        <div className={`flex-1 overflow-y-auto overscroll-contain custom-scrollbar ${isChat ? "flex flex-col overflow-hidden" : "p-4 lg:p-6"}`}>
          <div key={pathname} className={isChat ? "flex-1 w-full h-full flex flex-col" : "route-in max-w-[1480px] mx-auto"}>
            {role === "admin" ? children : <ViewerPage key={pathname} page={viewerPage(pathname)} />}
          </div>
        </div>
      </main>
    </div>
  );
}

function ShellSkeleton() {
  return (
    <div className="flex h-screen w-full overflow-hidden bg-bg" role="status" aria-label="Loading dashboard">
      <div className="hidden lg:flex">
        <div className="flex w-[52px] flex-col items-center gap-2.5 border-r border-border bg-rail py-3">
          <div className="skeleton size-8" />
          <div className="mt-2 skeleton size-8" />
          <div className="skeleton size-8" />
          <div className="skeleton size-8" />
        </div>
        <div className="sidebar-glow flex w-[236px] flex-col gap-2 border-r border-border p-3">
          <div className="skeleton h-7 w-32" />
          <div className="mt-4 skeleton h-3 w-16" />
          {Array.from({ length: 6 }, (_, i) => <div key={i} className="skeleton h-7 w-full" />)}
          <div className="mt-3 skeleton h-3 w-16" />
          {Array.from({ length: 4 }, (_, i) => <div key={i} className="skeleton h-7 w-full" />)}
        </div>
      </div>
      <div className="flex flex-1 flex-col">
        <div className="flex h-[52px] items-center gap-2 border-b border-border px-4">
          <div className="skeleton h-8 w-28" />
          <div className="ml-auto skeleton h-8 w-[220px]" />
        </div>
        <div className="grid grid-cols-1 gap-3 p-4 sm:grid-cols-2 lg:p-6 xl:grid-cols-4">
          {Array.from({ length: 4 }, (_, i) => <div key={i} className="skeleton h-[148px] rounded-[10px]" />)}
          <div className="skeleton h-[340px] rounded-[10px] sm:col-span-2 xl:col-span-3" />
          <div className="skeleton h-[340px] rounded-[10px]" />
        </div>
      </div>
    </div>
  );
}
