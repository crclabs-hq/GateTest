"use client";

/**
 * Triage dashboard — paste a repo URL + a live website URL, get a
 * localised verdict: SOURCE, SERVER, BROWSER, BUILD, MIXED, or UNKNOWN.
 *
 * Boss-Rule respect: this surface NEVER acts on the verdict. It
 * presents heuristic findings; the operator decides next steps.
 *
 * Auth: assumes the operator has already authenticated as admin via
 * /admin. The POST will 401 otherwise — handled with a clear message.
 *
 * The result view is VerdictCard.tsx and LayerCards.tsx; the plain-text
 * export is triage-copy.ts; the payload shapes are triage-types.ts.
 */

import { useState } from "react";
import { Mark } from "../_ui";
import { FleetIntelligencePanel } from "./FleetIntelligencePanel";
import { TriageLayers } from "./LayerCards";
import { VerdictCard, type Copied } from "./VerdictCard";
import { triageCopyText } from "./triage-copy";
import type { TriageResponse } from "./triage-types";
import { copyText } from "../../lib/clipboard";
import "../overview/glass-parts.css";
import "./triage.css";

export default function TriageDashboard() {
  const [repoUrl, setRepoUrl] = useState("");
  const [liveUrl, setLiveUrl] = useState("");
  const [serverUrl, setServerUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TriageResponse | null>(null);
  const [copied, setCopied] = useState<Copied>(false);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setResult(null);
    setLoading(true);
    try {
      const body: { repoUrl: string; liveUrl: string; serverUrl?: string } = {
        repoUrl: repoUrl.trim(),
        liveUrl: liveUrl.trim(),
      };
      if (serverUrl.trim()) body.serverUrl = serverUrl.trim();
      const res = await fetch("/api/admin/triage", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        setError("Not authenticated — log in via /admin first.");
        return;
      }
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(data.message || data.error || `HTTP ${res.status}`);
        return;
      }
      setResult(data as TriageResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  const copy = async (text: string, which: Exclude<Copied, false>) => {
    const done = await copyText(text);
    if (done.ok) {
      setCopied(which);
      setTimeout(() => setCopied(false), 1500);
    } else {
      setError("Clipboard write failed — long-press to copy manually.");
    }
  };
  const handleCopy = () => (result ? copy(result.markdown, "markdown") : undefined);
  // "Copy all findings": every layer's full findings as plain text (triage-copy.ts).
  const handleCopyAll = () => (result ? copy(triageCopyText(result), "all") : undefined);

  return (
    <main className="gt-admin-page gt-tr">
      <header className="gt-page-h">
        <h1>Triage</h1>
        <p>Paste a repo and the live URL. Find out if it is the source, the server, or the browser.</p>
      </header>

      <form onSubmit={handleSubmit} className="gt-panel" aria-label="New triage">
        <div className="gt-panel-h">
          <h2>New triage</h2>
          <span className="gt-read-stamp">never acts on the verdict</span>
        </div>
        <div className="gt-a-form">
          <label className="gt-a-fld" htmlFor="repoUrl">
            <span>GitHub repository URL</span>
            <input id="repoUrl" name="repoUrl" type="text" required value={repoUrl} onChange={(e) => setRepoUrl(e.target.value)} placeholder="https://github.com/owner/repo" />
          </label>
          <label className="gt-a-fld" htmlFor="liveUrl">
            <span>Live website URL</span>
            <input id="liveUrl" name="liveUrl" type="text" required value={liveUrl} onChange={(e) => setLiveUrl(e.target.value)} placeholder="https://example.com" />
          </label>
          <label className="gt-a-fld" htmlFor="serverUrl">
            <span>Server URL (optional, blank uses the live URL)</span>
            <input id="serverUrl" name="serverUrl" type="text" value={serverUrl} onChange={(e) => setServerUrl(e.target.value)} placeholder="https://api.example.com" />
          </label>
          <div className="gt-a-acts">
            <button type="submit" disabled={loading || !repoUrl.trim() || !liveUrl.trim()} className="gt-admin-btn gt-admin-btn-primary w-full sm:w-auto">
              {loading ? "Triaging…" : "Run Triage"}
            </button>
            {loading && <span className="gt-a-hint">Triage runs all three scans, about 30 to 60 seconds.</span>}
          </div>
        </div>
      </form>

      {error && (
        <div role="alert" className="gt-a-banner" data-state="fail">
          <Mark kind="failed" />
          <span>
            <b>Triage did not complete.</b> {error}
          </span>
        </div>
      )}

      <div className="gt-a-grid gt-tr-top">
        <VerdictCard result={result} copied={copied} onCopyAll={handleCopyAll} onCopyMarkdown={handleCopy} />
        <FleetIntelligencePanel />
      </div>

      {result && <TriageLayers result={result} />}

      <p className="gt-a-note">
        Triage runs all three scans (about 30 to 60 seconds). The verdict is heuristic: confidence reflects how strong the signal alignment was. Recommended next is a
        starting point, not a guarantee.
      </p>
    </main>
  );
}
