"use client";

import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import {
  SUPPORTED_FORMATS,
  FORMAT_LABELS,
  buildFindings,
  formatHandoff,
  type HandoffFormat,
  type HandoffModuleInput,
} from "@/app/lib/ai-handoff";

export interface AiHandoffExportProps {
  modules: readonly HandoffModuleInput[];
  repoUrl?: string;
  tier?: string;
  className?: string;
}

type CopyState = "idle" | "copied" | "blocked";
const COPY_RESET_MS = 2000;
const REVOKE_URL_MS = 1000;

/** Restrict a generated export filename to safe local filesystem characters. */
export function sanitizeFilename(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9._-]/g, "_").replace(/\.{2,}/g, ".").replace(/^[._]+/, "");
  return cleaned || "gatetest-findings.md";
}

export default function AiHandoffExport({ modules, repoUrl, tier, className }: AiHandoffExportProps) {
  const baseId = useId();
  const [format, setFormat] = useState<HandoffFormat>(SUPPORTED_FORMATS[0]);
  const [copyState, setCopyState] = useState<CopyState>("idle");
  const [showPreview, setShowPreview] = useState(false);

  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const revokeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeUrlRef = useRef<string | null>(null);

  const findings = useMemo(() => buildFindings(modules), [modules]);
  const handoff = useMemo(
    () => (findings.length > 0 ? formatHandoff(format, findings, { repoUrl, tier }) : null),
    [format, findings, repoUrl, tier],
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      if (revokeTimerRef.current !== null) clearTimeout(revokeTimerRef.current);
      if (activeUrlRef.current !== null) {
        URL.revokeObjectURL(activeUrlRef.current);
        activeUrlRef.current = null;
      }
    };
  }, []);

  if (findings.length === 0 || !handoff) return null;

  const headingId = `${baseId}-heading`;
  const panelId = `${baseId}-panel`;
  const formatLabel = FORMAT_LABELS[format];
  const safeFilename = sanitizeFilename(handoff.filename);

  function selectFormat(next: HandoffFormat) {
    if (copyTimerRef.current !== null) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
    setCopyState("idle");
    setFormat(next);
  }

  function handleTabKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    const idx = SUPPORTED_FORMATS.indexOf(format);
    const nextIdx =
      e.key === "ArrowRight" ? (idx + 1) % SUPPORTED_FORMATS.length
      : e.key === "ArrowLeft" ? (idx - 1 + SUPPORTED_FORMATS.length) % SUPPORTED_FORMATS.length
      : -1;
    if (nextIdx >= 0) {
      e.preventDefault();
      selectFormat(SUPPORTED_FORMATS[nextIdx]);
      e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
    }
  }

  async function handleCopy() {
    if (!handoff) return;
    if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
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
    setCopyState(ok ? "copied" : "blocked");
    copyTimerRef.current = setTimeout(() => {
      copyTimerRef.current = null;
      if (mountedRef.current) setCopyState("idle");
    }, COPY_RESET_MS);
  }

  function handleDownload() {
    if (!handoff || typeof document === "undefined" || typeof URL === "undefined") return;
    if (revokeTimerRef.current !== null) {
      clearTimeout(revokeTimerRef.current);
      revokeTimerRef.current = null;
    }
    if (activeUrlRef.current !== null) {
      URL.revokeObjectURL(activeUrlRef.current);
      activeUrlRef.current = null;
    }
    const blob = new Blob([handoff.content], { type: handoff.mimeType });
    const url = URL.createObjectURL(blob);
    activeUrlRef.current = url;
    const link = document.createElement("a");
    link.href = url;
    link.download = safeFilename;
    link.rel = "noopener";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    revokeTimerRef.current = setTimeout(() => {
      if (activeUrlRef.current === url) {
        URL.revokeObjectURL(url);
        activeUrlRef.current = null;
      }
      revokeTimerRef.current = null;
    }, REVOKE_URL_MS);
  }

  const copyAriaLabel =
    copyState === "copied" ? `${formatLabel} export copied to clipboard`
    : copyState === "blocked" ? `Clipboard access blocked for ${formatLabel} export`
    : `Copy ${formatLabel} export to clipboard`;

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
      <div
        className="rp-tabs"
        role="tablist"
        aria-label="Export format"
        onKeyDown={handleTabKeyDown}
        style={{ padding: "0 0 10px", marginBottom: 14 }}
      >
        {SUPPORTED_FORMATS.map((fmt) => (
          <button
            key={fmt}
            id={`${baseId}-tab-${fmt}`}
            type="button"
            role="tab"
            aria-selected={format === fmt}
            aria-controls={panelId}
            tabIndex={format === fmt ? 0 : -1}
            onClick={() => selectFormat(fmt)}
            className="rp-tab"
          >
            {FORMAT_LABELS[fmt]}
          </button>
        ))}
      </div>
      <div id={panelId} role="tabpanel" aria-labelledby={`${baseId}-tab-${format}`}>
        <div className="rp-acts-row">
          <button type="button" onClick={handleCopy} aria-label={copyAriaLabel} className="btn-primary rp-btn">
            {copyState === "copied" ? "Copied" : copyState === "blocked" ? "Copy blocked" : "Copy export"}
          </button>
          <button type="button" onClick={handleDownload} aria-label={`Download ${safeFilename}`} className="btn-secondary rp-btn">
            Download {safeFilename}
          </button>
          <button type="button" onClick={() => setShowPreview((v) => !v)} aria-expanded={showPreview} className="btn-secondary rp-btn">
            {showPreview ? "Hide preview" : "Preview"}
          </button>
        </div>
        <p className="rp-help" role="status" aria-live="polite">
          {copyState === "blocked"
            ? "Clipboard access was blocked by your browser. Use Download or Preview to grab the text."
            : copyState === "copied"
              ? `${formatLabel} export copied to clipboard.`
              : `Ready as ${safeFilename} (${handoff.mimeType}).`}
        </p>
        {showPreview && (
          <pre className="rp-cmd" style={{ maxHeight: 280, overflow: "auto" }}>
            <code>{handoff.content}</code>
          </pre>
        )}
      </div>
    </section>
  );
}
