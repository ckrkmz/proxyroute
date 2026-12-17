"use client";

import { useState } from "react";
import PropTypes from "prop-types";
import { useTf } from "@/i18n/runtime";
import { Button, Input, Modal } from "@/shared/components";
import Toggle from "@/shared/components/Toggle";
import {
  MAX_LEAD_MINUTES,
  MIN_LEAD_MINUTES,
  isAutoUseEnabled,
  isValidLeadMinutes,
} from "@/shared/services/resetCreditAutoUseConfig";
import { formatCreditDate } from "./utils";

const PROVIDER_NAMES = { codex: "Codex", claude: "Claude Code" };

export default function AutoResetModal({ isOpen, onClose, onSave, config, accounts }) {
  const tf = useTf();
  // Mounted only while open, so the initial state is always fresh.
  const [enabled, setEnabled] = useState(config.enabled);
  const [leadMinutes, setLeadMinutes] = useState(String(config.leadMinutes));
  const [overrides, setOverrides] = useState({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  const lead = Number(leadMinutes);
  const leadValid = leadMinutes.trim() !== "" && isValidLeadMinutes(lead);
  const draft = { enabled, connections: { ...config.connections, ...overrides } };

  const handleSave = async () => {
    setSaving(true);
    setError("");
    try {
      await onSave({ enabled, leadMinutes: lead, connections: overrides });
      onClose();
    } catch (saveError) {
      setError(saveError.message);
      setSaving(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Auto-use expiring resets"
      size="lg"
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>Cancel</Button>
          <Button onClick={handleSave} disabled={!leadValid || saving}>Save</Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <p className="text-[13px] text-text-muted">
          Uses a reset credit shortly before it expires, so it is not lost. A used credit cannot be restored.
        </p>

        <Toggle
          checked={enabled}
          onChange={setEnabled}
          label="All accounts"
          description="Also covers accounts added later. Accounts you set individually below keep their own choice."
        />

        <Input
          label="Minutes before expiry"
          type="number"
          min={String(MIN_LEAD_MINUTES)}
          max={String(MAX_LEAD_MINUTES)}
          step="1"
          value={leadMinutes}
          onChange={(e) => setLeadMinutes(e.target.value)}
          error={leadValid ? "" : `${MIN_LEAD_MINUTES} – ${MAX_LEAD_MINUTES}`}
          inputClassName="ring-1 ring-border"
        />

        {accounts.length === 0 ? (
          <p className="text-[12px] text-text-muted">No Codex or Claude accounts support reset credits yet.</p>
        ) : (
          <ul className="flex max-h-[40vh] flex-col divide-y divide-border overflow-auto rounded-[10px] border border-border">
            {accounts.map((account) => (
              <li key={account.id} className="flex items-center justify-between gap-3 px-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-[13px] text-text-main">{account.name}</p>
                  <p className="text-[12px] text-text-muted">
                    {PROVIDER_NAMES[account.provider]}
                    {!account.isActive && " · " + tf("disabled, will not run")}
                    {account.nextExpiresAt && " · " + tf("Next expiry: {date}", { date: formatCreditDate(account.nextExpiresAt) })}
                  </p>
                  {account.reviewAt ? (
                    <p className="text-[12px] text-danger">
                      {tf("Reset unconfirmed: {date}. Check the provider before using this credit again.", {
                        date: formatCreditDate(account.reviewAt),
                      })}
                    </p>
                  ) : account.last && (
                    <p className={`text-[12px] ${account.last.ok ? "text-success" : "text-danger"}`}>
                      {account.last.ok
                        ? tf("Used automatically: {date}", { date: formatCreditDate(account.last.at) })
                        : tf("Last attempt failed: {date} ({reason})", {
                          date: formatCreditDate(account.last.at),
                          reason: account.last.message || "unknown",
                        })}
                    </p>
                  )}
                </div>
                <Toggle
                  size="sm"
                  checked={isAutoUseEnabled(draft, account.id)}
                  onChange={(value) => setOverrides((prev) => ({ ...prev, [account.id]: value }))}
                  aria-label={tf("Auto-use resets for {name}", { name: account.name })}
                />
              </li>
            ))}
          </ul>
        )}

        {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
      </div>
    </Modal>
  );
}

AutoResetModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
  onSave: PropTypes.func.isRequired,
  config: PropTypes.object.isRequired,
  accounts: PropTypes.array.isRequired,
};
