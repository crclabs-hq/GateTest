"use client";

/**
 * The three layer cards (source, server, browser) and the markdown summary
 * under a run. Each layer says whether it ran, how many issues it counted,
 * the per-module breakdown (the answer to "what are the 42 issues?" when the
 * scan cannot return a detail string for every one) and its top findings.
 *
 * State is shape plus word, never colour alone: a layer that ran is the blue
 * circle and "Ran"; one that failed to run is the failed bar and "Failed to
 * run"; a module or finding that failed or is an error is the found square.
 */

import { useState } from "react";
import { Mark, StatusLabel } from "../_ui";
import type { MarkKind } from "../_ui/marks";
import { SCANNED_LAYERS, type Finding, type LayerResult, type Severity, type TriageResponse } from "./triage-types";

const SEVERITY_MARK: Record<Severity, MarkKind> = { error: "blocker", warning: "medium", info: "low" };
const moduleMark = (status: string): MarkKind => (status === "failed" ? "blocker" : status === "warning" ? "medium" : "low");

function ModuleList({ layer }: { layer: LayerResult }) {
  if (!layer.modulesBrief || layer.modulesBrief.length === 0) return null;
  return (
    <div className="gt-tr-sec">
      <h4 className="gt-tr-h">Module breakdown</h4>
      <ul className="gt-tr-rows">
        {layer.modulesBrief.map((m, i) => (
          <li key={i} className="gt-tr-row">
            <StatusLabel kind={moduleMark(m.status)}>
              <span className="gt-mono">{m.name}</span>
            </StatusLabel>
            <span className="gt-tr-n">
              {m.status} · {m.issues} issue{m.issues === 1 ? "" : "s"}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function FindingRow({ f }: { f: Finding }) {
  return (
    <li className="gt-tr-find">
      <StatusLabel kind={SEVERITY_MARK[f.severity]}>
        <span className="gt-mono gt-tr-mod">{f.module}</span> <span className="gt-tr-sev">{f.severity}</span>
      </StatusLabel>
      <div className="gt-tr-detail">{f.detail.length > 140 ? `${f.detail.slice(0, 140)}…` : f.detail}</div>
    </li>
  );
}

function LayerCard({ name, layer, open, onToggle }: { name: string; layer: LayerResult; open: boolean; onToggle: () => void }) {
  const shown = layer.topFindings.slice(0, open ? layer.topFindings.length : 5);
  const noDetail = layer.topFindings.length === 0 && (!layer.modulesBrief || layer.modulesBrief.length === 0);
  return (
    <section className="gt-panel" aria-label={`${name} layer`}>
      <div className="gt-panel-h">
        <h2 className="gt-tr-layer">{name}</h2>
        <span className="gt-read-stamp" title={layer.error || undefined}>
          <StatusLabel kind={layer.ok ? "pass" : "failed"}>{layer.ok ? "Ran" : "Failed to run"}</StatusLabel>
        </span>
      </div>
      <div className="gt-a-b">
        {!layer.ok && layer.error && (
          <p className="gt-fail gt-tr-err" role="status">
            {layer.error}
          </p>
        )}
        {/* A layer that failed to run counted nothing: its zeros were never measured, so no count is shown. */}
        {layer.ok && (
          <p className="gt-tr-counts">
            <b>{layer.totalIssues}</b> issues · <b>{layer.failedModules}</b> failed modules
          </p>
        )}
        <ModuleList layer={layer} />
        {noDetail && layer.ok ? (
          <p className="gt-a-none">
            <Mark kind="notrun" />
            <span>No findings returned.</span>
          </p>
        ) : null}
        {layer.topFindings.length > 0 && (
          <div className="gt-tr-sec">
            <h4 className="gt-tr-h">Top findings</h4>
            <ul className="gt-tr-rows">
              {shown.map((f, i) => (
                <FindingRow key={i} f={f} />
              ))}
            </ul>
            {layer.topFindings.length > 5 && (
              <button type="button" onClick={onToggle} className="gt-copy-btn gt-tr-more">
                {open ? `Show top 5` : `Show all ${layer.topFindings.length} findings`}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

export function TriageLayers({ result }: { result: TriageResponse }) {
  // Per-layer "show all findings" toggle, keyed by layer so the three cards
  // expand independently.
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  return (
    <>
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 gt-tr-layers">
        {SCANNED_LAYERS.map((key) => (
          <LayerCard
            key={key}
            name={key}
            layer={result.layers[key]}
            open={Boolean(expanded[key])}
            onToggle={() => setExpanded((s) => ({ ...s, [key]: !s[key] }))}
          />
        ))}
      </div>
      <section className="gt-panel" aria-label="Markdown summary">
        <div className="gt-panel-h">
          <h2>Markdown summary</h2>
          <span className="gt-read-stamp">copy it from the Verdict card</span>
        </div>
        <div className="gt-a-b">
          <pre className="gt-tr-md">{result.markdown}</pre>
        </div>
      </section>
    </>
  );
}
