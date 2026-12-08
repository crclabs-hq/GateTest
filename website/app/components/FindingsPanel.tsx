"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import CopyButton, { copyToClipboard } from "./CopyButton";
import { FindingWrong } from "./FindingWrong";
import { FindingDismiss } from "./FindingDismiss";
import { StateGlyph, type GlyphState } from "./StateGlyph";
import { ReportTabs, type ReportTab } from "./report/ReportTabs";
import { CheckTable } from "./report/CheckTable";
import { buildFindings, type Finding, type ModuleResult } from "./findings-parse";
import "./report/report.css";
import "./report/report-rows.css";
import { formatFindingsAsMarkdown } from "@/app/lib/copy-formatters";
import { moduleLabel, publicModuleName } from "@/app/lib/module-label";
import { customerCrash } from "@/app/lib/not-checked-copy";

export { buildFindings };
export type { Finding };

type Severity = Finding["severity"];

/** The mark and word of one finding. The page's own heuristic reads "error"; the hosted result carries no `blocking` flag, so the word is "error", never "blocking". */
const SEV: Record<Severity, { glyph: GlyphState; word: string }> = {
  error: { glyph: "blocking", word: "error" },
  warning: { glyph: "medium", word: "warning" },
  info: { glyph: "low", word: "note" },
};

const PANE_LEDE: Record<Severity, string> = {
  error: "The findings that need fixing first. The location is exact where the scan could read one.",
  warning: "Warnings inform. They are counted and shown, and they do not stop a merge on their own.",
  info: "Low-priority notes. Worth a look, never a blocker.",
};

interface Props {
  modules: ModuleResult[];
  repoUrl?: string;
  /** Current scan tier — when quick/full (scan-only), per-error Fix CTAs appear */
  tier?: string;
  /** Called when the user clicks a per-finding Fix CTA */
  onUpgradeToFix?: (finding: Finding) => void;
  /** Hosted scan id — rides on the per-finding "Wrong?" report */
  scanId?: string;
  /** Modules the scan did not run, when the page knows more than the rows say (a budget cut). */
  notChecked?: string[];
  /** The scan was cut, partial or not checked: an empty list is not "All clear" even when no module is named. */
  incomplete?: boolean;
}

function blobBase(repoUrl?: string): string | null {
  const m = repoUrl?.match(/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/|$)/);
  return m ? `https://github.com/${m[1]}/blob/HEAD` : null;
}

function FindingRow({ f, base, showFix, onFix, scanId, tier }: { f: Finding; base: string | null; showFix: boolean; onFix?: (f: Finding) => void; scanId?: string; tier?: string }) {
  const [copyState, setCopyState] = useState<"idle" | "copied" | "blocked">("idle");
  const mountedRef = useRef(true);
  const fileLine = f.file ? (f.line ? `${f.file}:${f.line}` : f.file) : null;
  const href = f.file && base ? `${base}/${f.file.replace(/^\/+/, "")}${f.line ? `#L${f.line}` : ""}` : null;
  const sev = SEV[f.severity];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (copyState === "idle") return;
    const t = setTimeout(() => setCopyState("idle"), 1400);
    return () => clearTimeout(t);
  }, [copyState]);

  async function copy() {
    if (!fileLine) return;
    const ok = await copyToClipboard(fileLine);
    if (mountedRef.current) setCopyState(ok ? "copied" : "blocked");
  }
  return (
    <li className="rp-row" data-finding-severity={f.severity}>
      <StateGlyph state={sev.glyph} label={sev.word} className="rp-glyph" />
      <div className="min-w-0">
        <span className="rp-msg">{f.message}</span>
        <div className="rp-meta">
          {fileLine && (
            <span className="rp-loc">
              {href ? <a href={href} target="_blank" rel="noopener noreferrer">{fileLine}</a> : fileLine}{" "}
              <button type="button" onClick={copy} className="rp-link" aria-label="Copy file and line" style={{ minHeight: 24, minWidth: 24 }}>
                {copyState === "copied" ? "Copied" : copyState === "blocked" ? "Copy blocked" : "Copy"}
              </button>
            </span>
          )}
          <span className="rp-chip">{f.moduleLabel}</span>
          <FindingDismiss rule={f.module} file={f.file} line={f.line} scanId={scanId} />
          <FindingWrong rule={f.module} file={f.file} scanId={scanId} tier={tier} />
        </div>
      </div>
      <div className="rp-acts">
        {showFix && f.severity === "error" && (
          <button type="button" onClick={() => onFix!(f)} className="btn-secondary rp-btn" style={{ minHeight: 28, padding: "0 12px", fontSize: 12.5 }} title="Upgrade to Scan + Fix to auto-fix this">
            Fix this →
          </button>
        )}
      </div>
    </li>
  );
}

export default function FindingsPanel({ modules, repoUrl, tier, onUpgradeToFix, scanId, notChecked = [], incomplete = false }: Props) {
  const showFix = (tier === "quick" || tier === "full") && !!onUpgradeToFix;
  const findings = useMemo(() => buildFindings(modules), [modules]);
  const [moduleFilter, setModuleFilter] = useState("all");
  const [query, setQuery] = useState("");
  const base = useMemo(() => blobBase(repoUrl), [repoUrl]);
  const availableModules = useMemo(() => Array.from(new Set(findings.map((f) => f.module))), [findings]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return findings.filter((f) => {
      if (moduleFilter !== "all" && f.module !== moduleFilter) return false;
      return !q || `${f.file || ""} ${f.message} ${f.moduleLabel}`.toLowerCase().includes(q);
    });
  }, [findings, moduleFilter, query]);

  if (findings.length === 0) {
    // "All clear" only for a scan that ran everything it was meant to: a module that did not run
    // is named, and the line says it is not a pass (doctrine 1 and 6).
    const skipped = Array.from(new Set([...modules.filter((m) => m.status === "skipped" || (m as { crashed?: unknown }).crashed).map((m) => m.name), ...notChecked]));
    const ran = modules.filter((m) => !skipped.includes(m.name)).length;
    return (
      <div className="glass-card rp-card rp-empty" data-findings-clear>
        {skipped.length > 0 || incomplete ? (
          <StateGlyph
            state="notChecked"
            label={<span><strong>No findings in the {ran} module{ran === 1 ? "" : "s"} that ran. Not a pass.</strong>{skipped.length > 0 ? ` Not checked: ${skipped.join(", ")}.` : " The scan was not completed."}</span>}
          />
        ) : (
          <StateGlyph state="pass" label={<span><strong>All clear.</strong> No findings across {modules.length} module{modules.length === 1 ? "" : "s"}.</span>} />
        )}
      </div>
    );
  }

  const filtering = moduleFilter !== "all" || query !== "";
  const renderTools = (rows: Finding[]) => {
    const markdown = rows.length > 0
      ? formatFindingsAsMarkdown({
          findings: rows.map((f) => ({
            severity: f.severity,
            module: publicModuleName(f.module),
            file: f.file,
            line: f.line,
            message: f.message,
          })),
          totalCount: findings.length,
          repoUrl,
        })
      : "";
    return (
      <div className="rp-tools">
        <label className="sr-only" htmlFor="findings-search">Search findings by file or message</label>
        <input id="findings-search" type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search file or message" className="rp-field" style={{ flex: "1 1 14rem", width: "auto" }} />
        {availableModules.length > 1 && (
          <>
            <label className="sr-only" htmlFor="findings-module">Filter by module</label>
            <select id="findings-module" value={moduleFilter} onChange={(e) => setModuleFilter(e.target.value)} className="rp-field" style={{ flex: "0 1 14rem", width: "auto", fontFamily: "var(--font-sans)" }}>
              <option value="all">All modules</option>
              {availableModules.map((m) => <option key={m} value={m}>{moduleLabel(m)}</option>)}
            </select>
          </>
        )}
        {filtering && <button type="button" className="btn-secondary rp-btn" onClick={() => { setModuleFilter("all"); setQuery(""); }}>Clear</button>}
        {rows.length > 0 && (
          <CopyButton
            text={markdown}
            label={`${rows.length} visible ${rows.length === 1 ? "finding" : "findings"} as markdown`}
            buttonText="Copy markdown"
            variant="report"
          />
        )}
      </div>
    );
  };

  const bySeverity = (s: Severity) => shown.filter((f) => f.severity === s);
  const total = (s: Severity) => findings.filter((f) => f.severity === s).length;
  const panel = (s: Severity) => {
    const rows = bySeverity(s);
    return (
      <>
        <p className="rp-lede">{PANE_LEDE[s]}</p>
        {renderTools(rows)}
        {rows.length === 0 ? (
          <p className="rp-empty">{filtering ? "No findings match the current filter." : `No ${SEV[s].word} findings.`}</p>
        ) : (
          <ul className="rp-list">
            {rows.map((f) => <FindingRow key={f.id} f={f} base={base} showFix={showFix} onFix={onUpgradeToFix} scanId={scanId} tier={tier} />)}
          </ul>
        )}
      </>
    );
  };

  // A module stamped `crashed` did not complete, whatever status it carries: the table says not checked, with the reason.
  const checkRows = modules.map((m) => {
    const c = (m as { crashed?: unknown }).crashed;
    return c ? { ...m, status: "skipped" as const, skipped: customerCrash(c) } : m;
  });
  const tabs: ReportTab[] = [
    { id: "errors", label: "Errors", count: total("error"), panel: panel("error") },
    { id: "warnings", label: "Warnings", count: total("warning"), panel: panel("warning") },
    { id: "notes", label: "Notes", count: total("info"), panel: panel("info") },
    { id: "checks", label: "All checks", count: modules.length, panel: (
      <>
        <p className="rp-lede">Every check that ran, with what it covered and how long it took. A check that did not run is listed as not checked.</p>
        <CheckTable rows={checkRows} />
      </>
    ) },
  ];
  const first = tabs.findIndex((t, i) => i < 3 && (t.count ?? 0) > 0);

  return (
    <div className="glass-card rp-card" data-findings-panel>
      <ReportTabs tabs={tabs} label="Result sections" initial={first < 0 ? 3 : first} />
    </div>
  );
}
