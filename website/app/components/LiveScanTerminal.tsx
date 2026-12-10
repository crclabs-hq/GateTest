"use client";

import { useState, useEffect, useRef } from "react";
import { TIERS } from "@/app/lib/checkout-tiers";
import CopyButton from "@/app/components/CopyButton";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import "./report/report.css";
import "./report/report-rows.css";
import "./panel/panel.css";
import { formatScanTranscript } from "@/app/lib/copy-formatters";
import { publicModuleName } from "@/app/lib/module-label";
import {
  classifyScanResponse,
  readJsonBody,
  gateLine,
  scanResultForCaller,
  tierScopeLine,
  type ScanOutcomeKind,
} from "@/app/lib/scan-outcome";
import { requestErrorMessage, timeoutSignal, TIMEOUT_MS } from "@/app/scan/status/fetch-timeout";

interface LogEntry {
  time: number;
  type: "module-fail" | "issue" | "info" | "complete" | "error";
  module?: string;
  message: string;
}

interface LiveScanTerminalProps {
  repoUrl: string;
  tier: string;
  sessionId?: string;
  onComplete: (result: Record<string, unknown>) => void;
  onError: (error: string) => void;
}

// /api/scan/run answers once, with every module's result, when the scan
// finishes — it does not stream progress. So while the request is in flight
// this terminal says it is WAITING and shows elapsed time; it never prints
// timed text dressed up as engine progress (admin audit 2026-09-29: it used
// to print "<module> — running on the engine" on a timer, for a module list
// that was not even the tier's). The result is classified by
// lib/scan-outcome.ts, so a failed request can never print "GATE: PASSED".
export default function LiveScanTerminal({ repoUrl, tier, sessionId, onComplete, onError }: LiveScanTerminalProps) {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [running, setRunning] = useState(true);
  const [outcome, setOutcome] = useState<ScanOutcomeKind | null>(null);
  // Set when the time budget cut the run: the badge reads PARTIAL / NOT CHECKED, never PASSED.
  const [notCheckedAll, setNotCheckedAll] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const terminalRef = useRef<HTMLDivElement>(null);
  const hasStarted = useRef(false);

  const addLog = (entry: Omit<LogEntry, "time">) => {
    setLogs((prev) => [...prev, { ...entry, time: Date.now() }]);
  };

  useEffect(() => {
    if (hasStarted.current) return;
    hasStarted.current = true;

    addLog({ type: "info", message: `GATETEST — Scanning ${repoUrl.replace("https://github.com/", "")}` });
    addLog({ type: "info", message: tierScopeLine(tier, TIERS) });
    addLog({ type: "info", message: "Waiting for the engine — it reports every module together when the scan finishes (no live per-module feed)." });

    fetch("/api/scan/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoUrl, tier, ...(sessionId ? { sessionId } : {}) }),
      // The route allows 300 s; past that the page says so instead of waiting for ever.
      signal: timeoutSignal(TIMEOUT_MS.longRun),
    })
      .then(async (res) => {
        const body = await readJsonBody(res);
        const result = classifyScanResponse(res.ok, res.status, body);
        const data = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        const mods = Array.isArray(data.modules) ? (data.modules as Array<Record<string, unknown>>) : [];

        for (const mod of mods) {
          const details = (mod.details as string[]) || [];
          const issues = (mod.issues as number) || 0;
          if (mod.status !== "failed" || issues === 0) continue;
          addLog({ type: "module-fail", module: publicModuleName(mod.name as string), message: `${publicModuleName(mod.name as string)} — ${issues} issue${issues > 1 ? "s" : ""} found` });
          for (const d of details.slice(0, 5)) addLog({ type: "issue", module: publicModuleName(mod.name as string), message: d });
          if (details.length > 5) addLog({ type: "info", message: `  ...${details.length - 5} more` });
        }

        addLog({ type: result.kind === "failed" ? "error" : "complete", message: `\n${gateLine(result, data.duration)}` });
        setOutcome(result.kind);
        setNotCheckedAll(result.cut?.status === "NOT_CHECKED");
        setRunning(false);
        onComplete(scanResultForCaller(body, result));
      })
      .catch((err) => {
        console.error("[live-scan-terminal] scan request failed:", err instanceof Error ? err.message : String(err));
        const msg = requestErrorMessage(err, "The scan request");
        addLog({ type: "error", message: `\nGATE: FAILED — ${msg}` });
        setOutcome("failed");
        setRunning(false);
        onError("the scan request failed");
      });
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoUrl, tier, onComplete, onError]);

  // Elapsed time while waiting — a clock, not a progress estimate.
  useEffect(() => {
    if (!running) return;
    const started = Date.now();
    const id = setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(id);
  }, [running]);

  // Auto-scroll
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.scrollTop = terminalRef.current.scrollHeight;
    }
  }, [logs]);

  // Colour is a token, and amber only on a finding line (DESIGN.md section 2); the rest is ink.
  const getColor = (type: LogEntry["type"]) => {
    switch (type) {
      case "module-fail": return "rp-t-found";
      case "issue": return "rp-t-dim";
      case "complete": return "rp-t-strong";
      case "error": return "rp-t-strong";
      default: return "rp-t-dim";
    }
  };

  const getPrefix = (type: LogEntry["type"]) => {
    switch (type) {
      case "module-fail": return "  ✗ ";
      case "issue": return "    → ";
      case "error": return "  ✗ ";
      default: return "  ";
    }
  };

  const statusWord = running ? "WAITING"
    : outcome === "failed" ? "FAILED"
    : outcome === "issues" ? "ISSUES"
    : outcome === "partial" ? (notCheckedAll ? "NOT CHECKED" : "PARTIAL")
    : "PASSED";
  const glyph: GlyphState = running ? "running"
    : outcome === "failed" ? "failed" : outcome === "issues" ? "blocking" : outcome === "partial" ? "notChecked" : "pass";
  const barClass = running ? "rp-t-bar rp-t-wait" : "rp-t-bar";

  const commandLine = `gatetest --suite ${tier} ${repoUrl.replace(/^https?:\/\/[^/]+\//, "")}`;
  const transcript = logs.length > 0
    ? formatScanTranscript({ logs, command: commandLine, prefixFor: getPrefix })
    : "";

  return (
    <div className="rp-term" data-outcome={running ? "waiting" : outcome ?? "none"}>
      {/* Terminal header */}
      <div className="rp-term-head">
        <span className="grow">
          {commandLine}
        </span>
        {logs.length > 0 && (
          <CopyButton
            text={transcript}
            label="scan transcript"
            buttonText="Copy log"
            variant="report"
            style={{ padding: "0 12px", fontSize: 12.5 }}
          />
        )}
        <span role="status"><StateGlyph state={glyph} label={statusWord} /></span>
      </div>

      {/* Activity bar: pulses while waiting (no progress estimate exists), solid when answered */}
      <div className="rp-t-track" aria-hidden="true">
        <div className={barClass} />
      </div>

      {/* Terminal output */}
      <div ref={terminalRef} className="rp-term-body" tabIndex={0} aria-label="Scan output">
        {logs.map((log, i) => (
          <div key={i} className={`${getColor(log.type)} whitespace-pre-wrap`}>
            {getPrefix(log.type)}{log.message}
          </div>
        ))}
        {running && (
          <div className="rp-t-dim mt-1">
            {"  "}waiting for results · {elapsed}s <span className="animate-pulse">▍</span>
          </div>
        )}
      </div>
    </div>
  );
}
