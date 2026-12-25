"use client";

import { useState } from "react";
import { Badge, Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { DAYBREAK_BLUE } from "@/shared/constants/keyAccess.js";
import KeyAccountPicker from "./KeyAccountPicker";
import KeySection from "./KeySection";

export default function KeyAccounts({ apiKey, connections, reload, onSaved }) {
  const daybreakBlue = apiKey.accessProgram === DAYBREAK_BLUE;
  const ids = apiKey.allowedConnections || [];
  const blockedIds = apiKey.blockedProviders || [];
  const [draft, setDraft] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // Starts as a one-line summary; the provider list opens downward on demand.
  const [open, setOpen] = useState(false);
  const selection = draft?.allowedConnections ?? ids;
  const blocked = draft?.blockedProviders ?? blockedIds;
  const providers = new Set(
    (connections || [])
      .filter((account) => selection.includes(account.id))
      .map((account) => account.provider),
  );
  const dirty = selection.length !== ids.length || selection.some((id) => !ids.includes(id)) ||
    blocked.length !== blockedIds.length || blocked.some((id) => !blockedIds.includes(id));

  async function save(next, nextBlocked) {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/keys/${encodeURIComponent(apiKey.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ allowedConnections: next, blockedProviders: nextBlocked }),
      });
      if (!response.ok) {
        setError(
          response.status === 401 || response.status === 403
            ? "Sign in as administrator to change allowed accounts"
            : "Could not save allowed accounts",
        );
        return;
      }
      const { key } = await response.json();
      onSaved({ allowedConnections: key.allowedConnections, blockedProviders: key.blockedProviders });
      setDraft(null);
    } catch {
      setError("Could not save allowed accounts");
    } finally {
      setSaving(false);
    }
  }

  return (
    <KeySection
      title="Allowed accounts"
      description="Only selected accounts are used; a provider with every account off is disabled for this key."
      icon="group"
      collapsible
      // Unsaved changes keep the list open so the save bar stays in view.
      open={open || dirty}
      onToggle={(next) => {
        if (next) reload?.();
        setOpen(next);
      }}
      action={
        <Badge size="sm" variant={selection.length ? "primary" : "default"}>
          {blocked.length ? (
            <span data-i18n-skip>{`${blocked.length} ${translate(blocked.length === 1 ? "disabled provider" : "disabled providers")}`}</span>
          ) : selection.length ? (
            <span data-i18n-skip>
              {`${selection.length} ${translate(selection.length === 1 ? "account" : "accounts")} · ${providers.size} ${translate(providers.size === 1 ? "provider" : "providers")}`}
            </span>
          ) : daybreakBlue && connections && connections.some((account) => account.daybreakBlue === true) ? (
            "All enrolled accounts"
          ) : (
            "All accounts"
          )}
        </Badge>
      }
    >
      <KeyAccountPicker
        daybreakBlue={daybreakBlue}
        connections={connections}
        selected={selection}
        blockedProviders={blocked}
        onOpen={reload}
        disabled={saving}
        onChange={(next, nextBlocked) => {
          setDraft({ allowedConnections: next, blockedProviders: nextBlocked });
          setError("");
        }}
      />
      {connections === false && (
        <Button variant="ghost" onClick={reload}>
          Retry
        </Button>
      )}
      {dirty && (
        <div className="mt-3 flex justify-end gap-2 border-t border-border pt-3">
          <Button size="sm" loading={saving} disabled={!connections} onClick={() => save(selection, blocked)}>
            Save
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setDraft(null);
              setError("");
            }}
          >
            Discard
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="mt-2 text-[13px] text-danger">
          {translate(error)}
        </p>
      )}
    </KeySection>
  );
}
