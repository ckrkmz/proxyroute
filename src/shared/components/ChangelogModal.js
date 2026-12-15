"use client";

import { useEffect, useState, useRef } from "react";
import { createPortal } from "react-dom";
import PropTypes from "prop-types";
import { GITHUB_CONFIG } from "@/shared/constants/config";
import { renderChangelogMarkdown } from "@/shared/utils/changelogMarkdown.js";

export default function ChangelogModal({ isOpen, onClose }) {
  const [result, setResult] = useState(null);
  const { html, error } = result || {};
  const loading = result === null;
  const modalRef = useRef(null);

  useEffect(() => {
    if (!isOpen || html !== undefined) return;
    const controller = new AbortController();
    fetch(GITHUB_CONFIG.changelogUrl, { signal: controller.signal })
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.text();
      })
      .then((md) => renderChangelogMarkdown(md, window))
      .then((html) => {
        if (!controller.signal.aborted) setResult({ html });
      })
      .catch((err) => {
        if (!controller.signal.aborted) setResult({ error: err.message || "Failed to load" });
      });
    return () => controller.abort();
  }, [isOpen, html]);

  useEffect(() => {
    const handleClickOutside = (e) => {
      if (modalRef.current && !modalRef.current.contains(e.target)) {
        onClose();
      }
    };
    if (isOpen) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [isOpen, onClose]);

  if (!isOpen || typeof document === "undefined") return null;

  return createPortal(
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      {/* Overlay */}
      <div
        className="absolute inset-0 bg-bg/70 backdrop-blur-sm"
        onClick={onClose}
      />

      {/* Modal content */}
      <div
        ref={modalRef}
        className="relative w-full max-w-3xl max-h-[85vh] flex flex-col rounded-[10px] border border-border bg-surface animate-in fade-in zoom-in-95 duration-200"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-border-subtle p-3">
          <h2 className="text-[15px] font-medium tracking-tight text-text-main">Change Log</h2>
          <button
            onClick={onClose}
            className="flex size-7 items-center justify-center rounded-[7px] border border-border bg-surface text-text-muted hover:bg-surface-2 hover:text-text-main transition-colors"
            aria-label="Close"
          >
            <span className="material-symbols-outlined text-[20px]">close</span>
          </button>
        </div>

        {/* Body */}
        <div className="p-6 overflow-y-auto flex-1">
          {loading && (
            <div className="flex items-center justify-center py-10 text-text-muted">
              <span className="material-symbols-outlined animate-spin mr-2">progress_activity</span>
              Loading...
            </div>
          )}
          {error && (
            <div className="py-4 text-danger text-[13px]">Failed to load changelog: {error}</div>
          )}
          {!loading && !error && html && (
            <div
              className="changelog-body text-text-main"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
        </div>
      </div>
    </div>,
    document.body
  );
}

ChangelogModal.propTypes = {
  isOpen: PropTypes.bool.isRequired,
  onClose: PropTypes.func.isRequired,
};
