"use client";

// Shown when auto-import ran on a server the browser is not running on.
export default function ServerSearchNote({ show }) {
  if (!show) return null;
  return (
    <p className="text-[12px] text-text-muted">
      ProxyRoute searched the computer it runs on, not the computer you are browsing from. Sign in to the app on that server, or enter the credentials manually below.
    </p>
  );
}
