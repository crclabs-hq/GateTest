"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  SUPPORTED_FORMATS, FORMAT_LABELS, buildFindings, formatHandoff,
  type HandoffFinding, type HandoffFormat, type HandoffFormatOptions, type HandoffModuleInput, type HandoffResult,
} from "@/app/lib/ai-handoff";
import { nextTabIndex } from "./report/report-logic";
import "./report/report.css";
import "./report/report-rows.css";

export interface AiHandoffExportProps {
  modules: readonly HandoffModuleInput[];
  repoUrl?: string;
  tier?: string;
  className?: string;
}

type ActionState = "idle" | "copied" | "copy-blocked" | "download-blocked";
const STATUS_RESET_MS = 2000;
const REVOKE_URL_MS = 1000;

/** Vendor-neutral display label for hosted website surfaces. */
export function websiteFormatLabel(fmt: HandoffFormat): string {
  return fmt === "claude-code" ? "AI Coding Agent" : FORMAT_LABELS[fmt];
}

/** Build a vendor-neutral website handoff payload for the selected format. */
export function buildWebsiteHandoff(
  fmt: HandoffFormat,
  findings: readonly HandoffFinding[],
  opts: HandoffFormatOptions,
): HandoffResult {
  const raw = formatHandoff(fmt, findings, opts);
  if (fmt !== "claude-code") return raw;
  return {
    ...raw,
    filename: "gatetest-findings.agent.md",
    content: raw.content.replace(/^# GateTest scan — handoff to [^\n]+/, "# GateTest scan — handoff to your AI coding agent"),
  };
}

/** Restrict a generated export filename to safe local filesystem characters. */
export function sanitizeFilename(name: unknown): string {
  if (typeof name !== "string") return "gatetest-findings.txt";
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, ".").replace(/^[._-]+/, "");
  return cleaned || "gatetest-findings.txt";
}

export default function AiHandoffExport({ modules, repoUrl, tier, className }: AiHandoffExportProps) {
  const baseId = useId();
  const [format, setFormat] = useState<HandoffFormat>(SUPPORTED_FORMATS[0]);
  const [actionState, setActionState] = useState<ActionState>("idle");
  const [showPreview, setShowPreview] = useState(false);

  const mountedRef = useRef(true);
  const statusTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revokeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeUrlRef = useRef<string | null>(null);

  const findings = useMemo(() => {
    try { return buildFindings(modules); } catch { return []; }
  }, [modules]);

  const handoff = useMemo(() => {
    if (findings.length === 0) return null;
    try { return buildWebsiteHandoff(format, findings, { repoUrl, tier }); } catch { return null; }
  }, [format, findings, repoUrl, tier]);

  function revokeActiveUrl() {
    if (activeUrlRef.current === null) return;
    const url = activeUrlRef.current;
    activeUrlRef.current = null;
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (statusTimerRef.current !== null) { clearTimeout(statusTimerRef.current); statusTimerRef.current = null; }
      if (revokeTimerRef.current !== null) { clearTimeout(revokeTimerRef.current); revokeTimerRef.current = null; }
      revokeActiveUrl();
    };
  }, []);

  if (findings.length === 0 || !handoff) return null;

  const headingId = `${baseId}-heading`;
  const panelId = `${baseId}-panel`;
  const selectedIdx = Math.max(0, SUPPORTED_FORMATS.indexOf(format));
  const formatLabel = websiteFormatLabel(format);
  const safeFilename = sanitizeFilename(handoff.filename);

  function scheduleStatusReset() {
    if (statusTimerRef.current !== null) { clearTimeout(statusTimerRef.current); statusTimerRef.current = null; }
    statusTimerRef.current = setTimeout(() => {
      statusTimerRef.current = null;
      if (mountedRef.current) setActionState("idle");
    }, STATUS_RESET_MS);
  }

  function selectFormat(next: HandoffFormat) {
    if (statusTimerRef.current !== null) {
      clearTimeout(statusTimerRef.current);
      statusTimerRef.current = null;
    }
    setActionState("idle");
    setFormat(next);
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const nextIdx = nextTabIndex(e.key, selectedIdx, SUPPORTED_FORMATS.length);
    if (nextIdx === null) return;
    e.preventDefault();
    selectFormat(SUPPORTED_FORMATS[nextIdx]);
    e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
  }

  async function handleCopy() {
    if (!handoff) return;
    if (statusTimerRef.current !== null) { clearTimeout(statusTimerRef.current); statusTimerRef.current = null; }
    let ok = false;
    if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      try {
        await navigator.clipboard.writeText(handoff.content);
        ok = true;
      } catch {
        ok = false;
      }
    }
    if (!mountedRef.current) return;
    setActionState(ok ? "copied" : "copy-blocked");
    scheduleStatusReset();
  }

  function handleDownload() {
    if (!handoff) return;
    if (statusTimerRef.current !== null) { clearTimeout(statusTimerRef.current); statusTimerRef.current = null; }
    const canDownload = typeof document !== "undefined" && typeof Blob === "function" && typeof URL !== "undefined" && typeof URL.createObjectURL === "function";
    if (!canDownload) {
      setActionState("download-blocked");
      scheduleStatusReset();
      return;
    }
    if (revokeTimerRef.current !== null) { clearTimeout(revokeTimerRef.current); revokeTimerRef.current = null; }
    revokeActiveUrl();
    let link: HTMLAnchorElement | null = null;
    try {
      const url = URL.createObjectURL(new Blob([handoff.content], { type: handoff.mimeType }));
      activeUrlRef.current = url;
      link = document.createElement("a");
      link.href = url;
      link.download = safeFilename;
      link.rel = "noopener";
      document.body.appendChild(link);
      link.click();
      if (mountedRef.current) setActionState("idle");
      revokeTimerRef.current = setTimeout(() => {
        if (activeUrlRef.current === url) revokeActiveUrl();
        revokeTimerRef.current = null;
      }, REVOKE_URL_MS);
    } catch {
      revokeActiveUrl();
      if (mountedRef.current) { setActionState("download-blocked"); scheduleStatusReset(); }
    } finally {
      link?.remove();
    }
  }

  const copyAriaLabel =
    actionState === "copied" ? `${formatLabel} export copied to clipboard`
    : actionState === "copy-blocked" ? `Clipboard access blocked for ${formatLabel} export`
    : `Copy ${formatLabel} export to clipboard`;

  const statusText =
    actionState === "copy-blocked" ? "Clipboard access was blocked by your browser. Use Download or Preview to grab the text."
    : actionState === "download-blocked" ? "Download was blocked by your browser. Use Copy export or Preview to grab the text."
    : actionState === "copied" ? `${formatLabel} export copied to clipboard.`
    : `Ready as ${safeFilename} (${handoff.mimeType}).`;

  return (
    <section
      className={className ? `glass-card rp-card rp-panel ${className}` : "glass-card rp-card rp-panel"}
      data-ai-handoff-export
      aria-labelledby={headingId}
    >
      <h2 id={headingId}>Export findings for your AI coding tool</h2>
      <p>
        Copy or download {findings.length} finding{findings.length === 1 ? "" : "s"} formatted for your coding agent,
        editor, or issue tracker.
      </p>
      <div className="rp-tabs" role="tablist" aria-label="Export format" onKeyDown={handleTabKeyDown} style={{ padding: "0 0 10px", marginBottom: 14 }}>
        {SUPPORTED_FORMATS.map((fmt, idx) => (
          <button
            key={fmt}
            id={`${baseId}-tab-${idx}`}
            type="button"
            role="tab"
            aria-selected={format === fmt}
            aria-controls={panelId}
            tabIndex={format === fmt ? 0 : -1}
            onClick={() => selectFormat(fmt)}
            className="rp-tab"
          >
            {websiteFormatLabel(fmt)}
          </button>
        ))}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={`${baseId}-tab-${selectedIdx}`}>
        <div className="rp-acts-row">
          <button type="button" onClick={handleCopy} aria-label={copyAriaLabel} className="btn-primary rp-btn">
            {actionState === "copied" ? "Copied" : actionState === "copy-blocked" ? "Copy blocked" : "Copy export"}
          </button>
          <button type="button" onClick={handleDownload} aria-label={`Download ${safeFilename}`} className="btn-secondary rp-btn">
            {actionState === "download-blocked" ? "Download blocked" : `Download ${safeFilename}`}
          </button>
          <button type="button" onClick={() => setShowPreview((v) => !v)} aria-expanded={showPreview} className="btn-secondary rp-btn">
            {showPreview ? "Hide preview" : "Preview"}
          </button>
        </div>
        <p className="rp-help" role="status" aria-live="polite">{statusText}</p>
        {showPreview && (
          <pre className="rp-cmd" style={{ maxHeight: 280, overflow: "auto" }}>
            <code>{handoff.content}</code>
          </pre>
        )}
      </div>
    </section>
  );
}
