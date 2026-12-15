"use client";

import { useState, useEffect, useCallback } from "react";
import { Card, Button, ModelSelectModal, ManualConfigModal } from "@/shared/components";
import Image from "next/image";
import BaseUrlSelect from "./BaseUrlSelect";
import { rememberEndpoint } from "./cliEndpointPresets";
import ApiKeySelect from "./ApiKeySelect";
import { matchKnownEndpoint } from "./cliEndpointMatch";

export default function JcodeToolCard({
  tool,
  isExpanded,
  onToggle,
  baseUrl,
  hasActiveProviders,
  apiKeys,
  activeProviders,
  cloudEnabled,
  initialStatus,
  tunnelEnabled,
  tunnelPublicUrl,
  tailscaleEnabled,
  tailscaleUrl,
}) {
  const [localStatus, setJcodeStatus] = useState(null);
  const jcodeStatus = localStatus ?? initialStatus;
  const checkingJcode = !jcodeStatus;
  const [applying, setApplying] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [message, setMessage] = useState(null);
  const [selection, setSelection] = useState(null);
  const [keyInputVersion, setKeyInputVersion] = useState(0);
  const [editedModel, setSelectedModel] = useState(null);
  const selectedModel = editedModel ?? jcodeStatus?.config?.providers?.["proxyroute"]?.default_model ?? "";
  const [modalOpen, setModalOpen] = useState(false);
  const [modelAliases, setModelAliases] = useState({});
  const [showManualConfigModal, setShowManualConfigModal] = useState(false);
  const [customBaseUrl, setCustomBaseUrl] = useState(null);

  const currentBaseUrl = jcodeStatus?.config?.providers?.["proxyroute"]?.base_url || "";

  const getConfigStatus = () => {
    if (!jcodeStatus?.installed) return null;
    if (!jcodeStatus?.hasProxyRoute) return "not_configured";
    const currentProvider = jcodeStatus.config?.providers?.["proxyroute"];
    if (!currentProvider) return "not_configured";
    return matchKnownEndpoint(currentProvider.base_url, { tunnelPublicUrl, tailscaleUrl }) ? "configured" : "other";
  };

  const configStatus = getConfigStatus();

  useEffect(() => {
    if (!isExpanded) return;
    const fetchModelAliases = async () => {
      try {
        const res = await fetch("/api/models/alias");
        const data = await res.json();
        if (res.ok) setModelAliases(data.aliases || {});
      } catch {
        console.log("Error fetching model aliases");
      }
    };
    fetchModelAliases();
  }, [isExpanded]);

  const checkJcodeStatus = useCallback(() => {
    return fetch("/api/cli-tools/jcode-settings")
      .then(res => res.json())
      .then(setJcodeStatus, () => setJcodeStatus({ error: "Failed to check settings" }));
  }, []);

  useEffect(() => {
    if (isExpanded && !jcodeStatus) checkJcodeStatus();
  }, [isExpanded, jcodeStatus, checkJcodeStatus]);

  const normalizeLocalhost = (url) => url.replace("://localhost", "://127.0.0.1");

  const getLocalBaseUrl = () => {
    if (typeof window !== "undefined") {
      return normalizeLocalhost(window.location.origin);
    }
    return "http://127.0.0.1:20128";
  };

  const url = (customBaseUrl ?? getLocalBaseUrl() ?? "").trim().replace(/\/+$/, "");
  const endpoint = !url || url.endsWith("/v1") ? url : url + "/v1";
  const selectedApiKey = selection?.endpoint === endpoint ? selection.key : "";
  const setSelectedApiKey = key => setSelection(key ? { endpoint, key } : null);

  const handleApplySettings = async () => {
    setApplying(true);
    setMessage(null);
    try {
      const res = await fetch("/api/cli-tools/jcode-settings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          baseUrl: endpoint,
          apiKey: selectedApiKey.trim(),
          models: selectedModel ? [selectedModel] : [],
        }),
      });
      const data = await res.json();
      if (res.ok) {
        setSelectedApiKey("");
        setKeyInputVersion(v => v + 1);
        // Remember the endpoint so it stays selectable next time
        rememberEndpoint(endpoint, { tunnelPublicUrl, tailscaleUrl });
        setMessage({ type: "success", text: "Settings applied successfully!" });
        checkJcodeStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to apply settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setApplying(false);
    }
  };

  const handleResetSettings = async () => {
    setRestoring(true);
    setMessage(null);
    try {
      const res = await fetch("/api/cli-tools/jcode-settings", { method: "DELETE" });
      const data = await res.json();
      if (res.ok) {
        setMessage({ type: "success", text: "Settings reset successfully!" });
        setSelectedModel("");
        setSelectedApiKey("");
        checkJcodeStatus();
      } else {
        setMessage({ type: "error", text: data.error || "Failed to reset settings" });
      }
    } catch (error) {
      setMessage({ type: "error", text: error.message });
    } finally {
      setRestoring(false);
    }
  };

  const handleModelSelect = (model) => {
    setSelectedModel(model.value);
    setModalOpen(false);
  };

  const getManualConfigs = () => {
    const keyToUse = selectedApiKey.trim() || "<API_KEY_FROM_DASHBOARD>";

    const configToml = `[providers.proxyroute]
type = "openai-compatible"
base_url = "${endpoint}"
auth = "bearer"
api_key_env = "JCODE_PROXYROUTE_API_KEY"
env_file = "provider-proxyroute.env"
default_model = "${selectedModel || "cc/claude-opus-4-7"}"
requires_api_key = true

[[providers.proxyroute.models]]
id = "${selectedModel || "cc/claude-opus-4-7"}"`;

    const envContent = `JCODE_PROXYROUTE_API_KEY="${keyToUse}"`;

    return [
      {
        filename: "~/.jcode/config.toml",
        content: configToml,
      },
      {
        filename: "~/.config/jcode/provider-proxyroute.env",
        content: envContent,
      },
    ];
  };

  return (
    <Card padding="xs" className="overflow-hidden">
      <div className="flex items-start justify-between gap-3 hover:cursor-pointer sm:items-center" onClick={onToggle}>
        <div className="flex min-w-0 items-center gap-3">
          <div className="size-8 flex items-center justify-center shrink-0">
            <Image src={tool.image || "/providers/jcode.png"} alt={tool.name} width={32} height={32} className="size-8 object-contain rounded-[8px]" sizes="32px" onError={(e) => { e.target.style.display = "none"; }} loading="lazy" decoding="async" />
          </div>
          <div className="min-w-0">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3 className="font-medium text-[13px]">{tool.name}</h3>
              {configStatus === "configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-emerald-500/12 text-success rounded-[5px]">Connected</span>}
              {configStatus === "not_configured" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-brand-500/15 text-brand-300 rounded-[5px]">Not configured</span>}
              {configStatus === "other" && <span className="px-1.5 py-0.5 text-[10px] font-medium bg-brand-500/15 text-brand-300 rounded-[5px]">Other</span>}
            </div>
            <p className="text-[12px] text-text-muted truncate">{tool.description}</p>
          </div>
        </div>
        <span className={`material-symbols-outlined text-text-muted text-[20px] transition-transform ${isExpanded ? "rotate-180" : ""}`}>expand_more</span>
      </div>

      {isExpanded && (
        <div className="mt-4 pt-4 border-t border-border flex flex-col gap-4">
          {checkingJcode && (
            <div className="flex items-center gap-2 text-text-muted">
              <span className="material-symbols-outlined animate-spin">progress_activity</span>
              <span>Checking jcode CLI...</span>
            </div>
          )}

          {jcodeStatus?.error && (
            <p role="alert" className="text-[13px] text-danger">{jcodeStatus.error}</p>
          )}

          {!checkingJcode && jcodeStatus?.installed === false && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-col gap-3 p-4 bg-brand-500/15 border border-brand-500/30 rounded-[8px]">
                <div className="flex items-start gap-3">
                  <span className="material-symbols-outlined text-brand-400">warning</span>
                  <div className="flex-1">
                    <p className="font-medium text-brand-300">jcode CLI not detected locally</p>
                    <p className="text-[13px] text-text-muted mt-1">Install jcode to enable automatic configuration:</p>
                    <code className="block mt-2 p-2 bg-bg-alt rounded-[8px] text-[12px] font-mono">
                      curl -fsSL https://raw.githubusercontent.com/1jehuang/jcode/master/scripts/install.sh | bash
                    </code>
                    <p className="text-[13px] text-text-muted mt-2">Manual configuration is still available if proxyroute is deployed on a remote server.</p>
                  </div>
                </div>
                <div className="flex items-center gap-2 pl-9">
                  <Button variant="secondary" size="sm" onClick={() => setShowManualConfigModal(true)} className="!bg-brand-500/20 !border-brand-500/40 !text-brand-300 hover:!bg-brand-500/25">
                    <span className="material-symbols-outlined text-[18px] mr-1">content_copy</span>
                    Manual Config
                  </Button>
                </div>
              </div>
            </div>
          )}

          {!checkingJcode && jcodeStatus?.installed && (
            <>
              <div className="flex flex-col gap-2">
                {/* Info notes */}
                {tool.notes && tool.notes.length > 0 && (
                  <div className="flex flex-col gap-2 mb-2">
                    {tool.notes.map((note, idx) => (
                      <div key={idx} className={`flex items-start gap-2 p-2 rounded-[8px] text-[12px] ${
                        note.type === "info" ? "bg-brand-500/15 text-brand-300" :
                        note.type === "warning" ? "bg-brand-500/15 text-brand-300" :
                        "bg-surface-2 text-text-muted"
                      }`}>
                        <span className="material-symbols-outlined text-[14px] mt-0.5">
                          {note.type === "info" ? "info" : note.type === "warning" ? "warning" : "help"}
                        </span>
                        <span>{note.text}</span>
                      </div>
                    ))}
                  </div>
                )}

                {/* Endpoint (selector) */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr] sm:items-center sm:gap-2">
                  <span className="text-[12px] font-medium text-text-main sm:text-right sm:text-[13px]">Select Endpoint</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <BaseUrlSelect
                    value={customBaseUrl ?? endpoint}
                    onChange={url => {
                      if (url !== customBaseUrl) setSelectedApiKey("");
                      setCustomBaseUrl(url);
                    }}
                    requiresExternalUrl={tool.requiresExternalUrl}
                    tunnelEnabled={tunnelEnabled}
                    tunnelPublicUrl={tunnelPublicUrl}
                    tailscaleEnabled={tailscaleEnabled}
                    tailscaleUrl={tailscaleUrl}
                    currentUrl={currentBaseUrl}
                  />
                </div>

                {/* Current configured */}
                {jcodeStatus?.config?.providers?.["proxyroute"]?.base_url && (
                  <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                    <span className="text-[12px] font-medium text-text-main sm:text-right sm:text-[13px]">Current</span>
                    <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                    <span className="min-w-0 truncate rounded-[8px] bg-bg-alt px-2 py-2 text-[12px] text-text-muted sm:py-1.5">
                      {jcodeStatus.config.providers["proxyroute"].base_url}
                    </span>
                  </div>
                )}

                {/* API Key */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-[12px] font-medium text-text-main sm:text-right sm:text-[13px]">API Key</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <ApiKeySelect key={`${endpoint}:${keyInputVersion}`} keepExisting value={selectedApiKey} onChange={setSelectedApiKey} apiKeys={apiKeys} cloudEnabled={cloudEnabled} />
                </div>

                {/* Default Model */}
                <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-[8rem_auto_1fr_auto] sm:items-center sm:gap-2">
                  <span className="text-[12px] font-medium text-text-main sm:text-right sm:text-[13px]">Default Model</span>
                  <span className="material-symbols-outlined hidden text-text-muted text-[14px] sm:inline">arrow_forward</span>
                  <div className="relative w-full min-w-0">
                    <input type="text" value={selectedModel} onChange={(e) => setSelectedModel(e.target.value)} placeholder="cc/claude-opus-4-7" className="w-full min-w-0 pl-2 pr-7 py-2 bg-bg-alt rounded-[8px] border border-border text-[12px] focus:outline-none focus:ring-2 focus:ring-brand-500/20 sm:py-1.5" />
                    {selectedModel && <button onClick={() => setSelectedModel("")} className="absolute right-1 top-1/2 -translate-y-1/2 p-0.5 text-text-muted hover:text-danger rounded-[8px] transition-colors" title="Clear"><span className="material-symbols-outlined text-[14px]">close</span></button>}
                  </div>
                  <button onClick={() => setModalOpen(true)} disabled={!hasActiveProviders} className={`w-full sm:w-auto rounded-[8px] border px-2 py-2 text-[12px] transition-colors sm:py-1.5 whitespace-nowrap sm:shrink-0 ${hasActiveProviders ? "bg-surface border-border text-text-main hover:border-brand-500 cursor-pointer" : "opacity-50 cursor-not-allowed border-border"}`}>Select</button>
                </div>

                {/* Usage hint */}
                <div className="flex flex-col gap-1 p-3 bg-brand-500/10 border border-brand-500/30 rounded-[8px]">
                  <p className="text-[12px] font-medium text-brand-300">Usage:</p>
                  <code className="text-[12px] font-mono text-text-muted">jcode --provider-profile proxyroute</code>
                  <code className="text-[12px] font-mono text-text-muted">jcode --provider-profile proxyroute --model {selectedModel || "cc/claude-opus-4-7"}</code>
                </div>
              </div>

              {message && (
                <div className={`flex items-center gap-2 px-2 py-1.5 rounded-[8px] text-[12px] ${message.type === "success" ? "bg-emerald-500/12 text-success" : "bg-rose-500/12 text-danger"}`}>
                  <span className="material-symbols-outlined text-[14px]">{message.type === "success" ? "check_circle" : "error"}</span>
                  <span>{message.text}</span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-2 sm:flex sm:items-center">
                <Button variant="primary" size="sm" onClick={handleApplySettings} disabled={!endpoint || !selectedModel} loading={applying}>
                  <span className="material-symbols-outlined text-[14px] mr-1">save</span>Apply
                </Button>
                <Button variant="outline" size="sm" onClick={handleResetSettings} disabled={!jcodeStatus?.hasProxyRoute} loading={restoring}>
                  <span className="material-symbols-outlined text-[14px] mr-1">restore</span>Reset
                </Button>
                <Button variant="ghost" size="sm" onClick={() => setShowManualConfigModal(true)}>
                  <span className="material-symbols-outlined text-[14px] mr-1">content_copy</span>Manual Config
                </Button>
              </div>
            </>
          )}
        </div>
      )}

      {modalOpen && (
        <ModelSelectModal
          isOpen={modalOpen}
          onClose={() => setModalOpen(false)}
          onSelect={handleModelSelect}
          selectedModel={selectedModel}
          activeProviders={activeProviders}
          modelAliases={modelAliases}
          title="Select Model for jcode"
        />
      )}

      <ManualConfigModal
        isOpen={showManualConfigModal}
        onClose={() => setShowManualConfigModal(false)}
        title="jcode - Manual Configuration"
        configs={getManualConfigs()}
      />
    </Card>
  );
}
