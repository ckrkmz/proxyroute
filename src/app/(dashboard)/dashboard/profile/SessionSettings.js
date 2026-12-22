"use client";

import { useState } from "react";
import { Button, Card, ConfirmModal, Input, Select } from "@/shared/components";

const list = (text) =>
  text
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);

export function SettingsCard({ icon, title, heading: Heading = "h3", children }) {
  return (
    <Card>
      <div className="mb-4 flex items-center gap-3">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-[8px] border border-border bg-surface-2 text-brand-400">
          <span className="material-symbols-outlined text-[20px]" aria-hidden="true">
            {icon}
          </span>
        </div>
        <Heading className="text-[15px] font-medium tracking-tight text-text-main">{title}</Heading>
      </div>
      {children}
    </Card>
  );
}

export default function SessionSettings({ settings }) {
  const [emails, setEmails] = useState(() => settings.ssoAdminEmails.join(", "));
  const [groups, setGroups] = useState(() => settings.ssoAdminGroups.join(", "));
  const [access, setAccess] = useState(() => settings.ssoAccess);
  const [allowedEmails, setAllowedEmails] = useState(() => settings.ssoAllowedEmails.join(", "));
  const [allowedDomains, setAllowedDomains] = useState(() => settings.ssoAllowedDomains.join(", "));
  const [allowedGroups, setAllowedGroups] = useState(() => settings.ssoAllowedGroups.join(", "));
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  async function save(event) {
    event.preventDefault();
    setBusy(true);
    try {
      const res = await fetch("/api/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ssoAdminEmails: list(emails), ssoAdminGroups: list(groups), ssoAccess: access,
          ssoAllowedEmails: list(allowedEmails), ssoAllowedDomains: list(allowedDomains), ssoAllowedGroups: list(allowedGroups),
        }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        setMessage(data?.error || "Could not save SSO access rules.");
        return;
      }
      setMessage("SSO access rules saved. If they changed, everyone needs to sign in again.");
    } catch {
      setMessage("Could not save SSO access rules.");
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    setBusy(true);
    try {
      const res = await fetch("/api/auth/sessions/revoke", { method: "POST" });
      if (!res.ok) throw new Error();
      window.location.replace("/login");
    } catch {
      setConfirm(false);
      setMessage("Could not end dashboard sessions.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <SettingsCard icon="admin_panel_settings" title="Dashboard access">
      <p className="my-3 text-[13px] text-text-muted">
        SSO administrators can always sign in. Other allowed SSO users have read-only access. Separate entries with commas.
      </p>
      {access === "anyone" && (
        <p className="mb-3 text-[13px] text-amber-700 dark:text-amber-400">
          Anyone your identity provider authenticates can read this dashboard. Add the people who need access, then switch to listed users only.
        </p>
      )}
      <form onSubmit={save} className="grid items-end gap-4 sm:grid-cols-2">
        <Input
          id="sso-admin-emails"
          label="SSO administrator emails"
          value={emails}
          onChange={(e) => setEmails(e.target.value)}
        />
        <Input
          id="sso-admin-groups"
          label="SSO administrator groups"
          value={groups}
          onChange={(e) => setGroups(e.target.value)}
        />
        <Select
          id="sso-access"
          aria-label="Who can sign in with SSO"
          label="Who can sign in with SSO"
          className="sm:col-span-2"
          value={access}
          onChange={(e) => setAccess(e.target.value)}
          options={[
            { value: "restricted", label: "Only administrators and listed users" },
            { value: "anyone", label: "Anyone from the identity provider" },
          ]}
        />
        <Input
          id="sso-allowed-emails"
          label="Allowed emails"
          value={allowedEmails}
          onChange={(e) => setAllowedEmails(e.target.value)}
        />
        <Input
          id="sso-allowed-domains"
          label="Allowed email domains"
          placeholder="example.com"
          value={allowedDomains}
          onChange={(e) => setAllowedDomains(e.target.value)}
        />
        <Input
          id="sso-allowed-groups"
          label="Allowed groups"
          value={allowedGroups}
          onChange={(e) => setAllowedGroups(e.target.value)}
        />
        <Button type="submit" className="justify-self-start sm:col-span-2" disabled={busy}>
          Save access rules
        </Button>
      </form>
      <div className="mt-4 border-t border-border-subtle pt-4">
        <Button variant="danger" disabled={busy} onClick={() => setConfirm(true)}>
          End all sessions
        </Button>
      </div>
      <p role="status" className="mt-2 text-[13px] text-text-muted">
        {message}
      </p>
      <ConfirmModal
        isOpen={confirm}
        onClose={() => setConfirm(false)}
        onConfirm={revoke}
        title="End all sessions"
        message="Everyone, including you, will need to sign in again."
        confirmText="End all sessions"
        loading={busy}
      />
    </SettingsCard>
  );
}
