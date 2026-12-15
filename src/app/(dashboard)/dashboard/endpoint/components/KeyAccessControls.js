"use client";

// Per-API-key access control on the Endpoint page.
// "Restrict model and combo access" toggle per key; when on, the key may call only the listed
// combos/models, shown as removable badges. Entries are picked with the same
// shared ModelSelectModal the combo editor uses (combos first, then models).
import { useState } from "react";
import KeySection from "./KeySection";
import { translate, useTf } from "@/i18n/runtime";
import PropTypes from "prop-types";
import { Toggle, ModelSelectModal } from "@/shared/components";
import KeyAccessProgram from "./KeyAccessProgram";
import { DAYBREAK_BLUE } from "@/shared/constants/keyAccess.js";

export default function KeyAccessControls({ apiKey, onChange, onRequestRestrict, onSaved }) {
  const [draft, setDraft] = useState(null);
  const locked = apiKey.accessProgram === DAYBREAK_BLUE;
  return (
    <>
      <KeyAccessProgram apiKey={apiKey} onSaved={onSaved} draft={draft} setDraft={setDraft} />
      {!locked && !draft && (
        <ModelAccessControls apiKey={apiKey} onChange={onChange} onRequestRestrict={onRequestRestrict} />
      )}
    </>
  );
}

function ModelAccessControls({ apiKey, onChange, onRequestRestrict }) {
  const tf = useTf();
  const access = apiKey.access || { restricted: false, allow: [] };
  const [pickerOpen, setPickerOpen] = useState(false);
  const [activeProviders, setActiveProviders] = useState([]);
  const [modelAliases, setModelAliases] = useState({});

  const openPicker = async () => {
    setPickerOpen(true);
    // Same sources the combo editor feeds the picker with.
    try {
      const [providersRes, aliasRes] = await Promise.all([
        fetch("/api/providers"),
        fetch("/api/models/alias"),
      ]);
      if (providersRes.ok) setActiveProviders((await providersRes.json()).connections || []);
      if (aliasRes.ok) setModelAliases((await aliasRes.json()).aliases || {});
    } catch (error) {
      console.log("Error loading picker data:", error);
    }
  };

  const setAllow = (allow) => onChange({ restricted: true, allow });
  const add = (model) => {
    const value = model?.value;
    if (value && !access.allow.some((e) => e.toLowerCase() === value.toLowerCase()))
      setAllow([...access.allow, value]);
  };
  const remove = (value) => setAllow(access.allow.filter((e) => e !== value));

  return (
    <KeySection
      icon="lock"
      title="Model and combo access"
      description="Restrict model and combo access"
      action={
        <Toggle
          size="sm"
          checked={access.restricted}
          aria-label={translate("Restrict model and combo access")}
          onChange={(checked) =>
            checked ? onRequestRestrict() : onChange({ restricted: false, allow: access.allow })
          }
        />
      }
    >
      {access.restricted && (
        <div className="mt-2 flex flex-wrap items-center gap-1.5">
          {access.allow.length === 0 && (
            <span className="text-xs text-warning">
              No combos or models allowed — this key can call nothing.
            </span>
          )}
          {access.allow.map((entry) => (
            <span
              key={entry}
              className="flex items-center gap-1 rounded-[5px] border border-brand-500/30 bg-brand-500/15 px-1.5 py-0.5 font-mono text-[11px] text-text-main"
            >
              {entry}
              <button
                onClick={() => remove(entry)}
                className="rounded text-text-muted hover:text-danger"
                title={tf("Remove {item}", { item: entry })}
                aria-label={tf("Remove {item}", { item: entry })}
              >
                <span className="material-symbols-outlined leading-none" style={{ fontSize: "12px" }}>
                  close
                </span>
              </button>
            </span>
          ))}
          <button
            onClick={openPicker}
            className="flex items-center gap-0.5 rounded-[5px] border border-dashed border-border px-1.5 py-0.5 text-[11px] font-medium text-primary hover:border-brand-500/50"
          >
            <span className="material-symbols-outlined leading-none" style={{ fontSize: "14px" }}>
              add
            </span>
            Add combo or model
          </button>
        </div>
      )}
      {pickerOpen && (
        <ModelSelectModal
          isOpen={pickerOpen}
          onClose={() => setPickerOpen(false)}
          onSelect={add}
          onDeselect={(model) =>
            remove(access.allow.find((e) => e.toLowerCase() === String(model?.value).toLowerCase()))
          }
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title={tf('Allowed for "{key}"', { key: apiKey.name })}
          addedModelValues={access.allow}
          closeOnSelect={false}
        />
      )}
    </KeySection>
  );
}

KeyAccessControls.propTypes = {
  apiKey: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string,
    accessProgram: PropTypes.string,
    access: PropTypes.shape({ restricted: PropTypes.bool, allow: PropTypes.arrayOf(PropTypes.string) }),
  }).isRequired,
  onChange: PropTypes.func.isRequired,
  onRequestRestrict: PropTypes.func.isRequired,
  onSaved: PropTypes.func.isRequired,
};
