"use client";

import { useState } from "react";
import { Button, Card, Input } from "@/shared/components";

export default function PasswordSetupPage() {
  const [newPassword, setNewPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(e) {
    e.preventDefault();
    setError("");
    setBusy(true);
    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ newPassword }),
      });
      if (!res.ok) throw new Error((await res.json()).error || "Could not change the password.");
      window.location.replace("/dashboard");
    } catch (e) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center p-4">
      <Card padding="lg" className="w-full max-w-sm">
        <h1 className="mb-2 text-xl font-medium">Change the initial password</h1>
        <p className="mb-4 text-text-muted">Set a new password to continue to the dashboard.</p>
        <form onSubmit={submit} className="flex flex-col gap-4">
          <label htmlFor="new-password">New password</label>
          <Input id="new-password" type="password" autoComplete="new-password" required
            value={newPassword} onChange={(e) => setNewPassword(e.target.value)} />
          {error && <p role="alert" className="text-danger">{error}</p>}
          <Button type="submit" variant="primary" loading={busy}>Set password</Button>
        </form>
        <form action="/api/auth/logout" method="post" onSubmit={async (e) => {
          e.preventDefault();
          try {
            if (!(await fetch("/api/auth/logout", { method: "POST" })).ok) throw new Error();
            window.location.replace("/login");
          } catch {
            setError("Could not sign out. Try again.");
          }
        }}>
          <Button type="submit" variant="ghost" disabled={busy} className="mt-2">Sign out</Button>
        </form>
      </Card>
    </main>
  );
}
