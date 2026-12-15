"use client";

import { useState } from "react";
import { Button } from "@/shared/components";
import { translate } from "@/i18n/runtime";
import { DAYBREAK_BLUE } from "@/shared/constants/keyAccess.js";
import { DaybreakBlueField, DaybreakBlueModelList } from "./DaybreakBlueField";
import KeySection from "./KeySection";

export default function KeyAccessProgram({ apiKey, onSaved, draft, setDraft }) {
  const saved = apiKey.accessProgram === DAYBREAK_BLUE;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const enabled = draft ?? saved;

  async function save(event) {
    event.preventDefault();
    if (saving || enabled === saved) return;
    setSaving(true);
    setError("");
    try {
      const response = await fetch(`/api/keys/${encodeURIComponent(apiKey.id)}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessProgram: enabled ? DAYBREAK_BLUE : null }),
      });
      if (!response.ok) {
        setError(response.status === 401 || response.status === 403
          ? "Sign in as administrator to change Daybreak Blue"
          : "Could not save the access program");
        return;
      }
      const { key } = await response.json();
      onSaved({ accessProgram: key.accessProgram });
      setDraft(null);
    } catch {
      setError("Could not save the access program");
    } finally {
      setSaving(false);
    }
  }

  return (
    <KeySection icon="lock" title="Access program">
      <form onSubmit={save}>
        <DaybreakBlueField checked={enabled} disabled={saving} onChange={(checked) => {
          setDraft(checked);
          setError("");
        }} />
        {(enabled || saved) && <DaybreakBlueModelList />}
        {enabled !== saved && (
          <div className="mt-3 flex gap-2">
            <Button size="sm" type="submit" loading={saving}>Save</Button>
            <Button size="sm" type="button" variant="ghost" disabled={saving} onClick={() => {
              setDraft(null);
              setError("");
            }}>Discard</Button>
          </div>
        )}
        {error && <p role="alert" className="mt-2 text-sm text-danger">{translate(error)}</p>}
      </form>
    </KeySection>
  );
}
