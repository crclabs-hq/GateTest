"use client";
import { PLATFORM_SITE_URL } from "@/app/lib/platform-config";

import { useState } from "react";
import { NuclearFixSnippets } from "./NuclearFixSnippets";

// The "Forensic Scan" tab: full-stack domain diagnosis (DNS, ports, SSL,
// headers, performance, availability, redirects, email auth), then "Fix
// Everything", which generates config snippets for any domain. Nothing runs on
// a server: the SSH path was retired with port 22 (2026-09-16).

interface NuclearFinding {
  category: string;
  severity: "error" | "warning" | "info" | "pass";
  title: string;
  detail: string;
}

export function NuclearScanTab() {
  const [url, setUrl] = useState("");
  const [scanning, setScanning] = useState(false);
  const [fixing, setFixing] = useState(false);
  const [result, setResult] = useState<Record<string, unknown> | null>(null);
  const [error, setError] = useState("");
  const [fixResult, setFixResult] = useState<Record<string, unknown> | null>(null);

  async function runNuclear() {
    if (!url) { setError("Enter a URL"); return; }
    setScanning(true); setResult(null); setError(""); setFixResult(null);
    try {
      const res = await fetch("/api/scan/nuclear", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url }),
      });
      const data = await res.json();
      if (!res.ok) { setError(data.error || "Scan failed"); return; }
      setResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Scan failed");
    } finally { setScanning(false); }
  }

  async function fixEverything() {
    if (!result) return;
    setFixing(true);
    setError("");
    try {
      const issueFindings = (result.findings as NuclearFinding[] || [])
        .filter(f => f.severity === "error" || f.severity === "warning");

      // Config snippets: for any domain; nothing runs on a server.
      const res = await fetch("/api/scan/server-fix", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          hostname: result.hostname,
          modules: issueFindings.reduce((acc, f) => {
            const cat = f.category.toLowerCase().replace(/[^a-z]/g, "");
            const existing = acc.find((m) => m.name === cat);
            if (existing) { existing.details.push(`${f.severity}: ${f.title} - ${f.detail}`); }
            else { acc.push({ name: cat, status: "failed", details: [`${f.severity}: ${f.title} - ${f.detail}`] }); }
            return acc;
          }, [] as Array<{ name: string; status: string; details: string[] }>),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError((data as { error?: string }).error || `Fix plan failed (the server answered ${res.status}).`); return; }
      setFixResult(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Fix failed");
    } finally { setFixing(false); }
  }

  const findings = (result?.findings as NuclearFinding[]) || [];
  const summary = result?.summary as { errors: number; warnings: number; passes: number; total: number } | undefined;
  const diagnosis = (result?.diagnosis as string[]) || [];

  return (
    <>
      <div className="rounded-xl bg-white border border-gray-200 shadow-sm p-6 mb-6 border-l-4 border-l-gray-900">
        <div className="flex items-start gap-3 mb-3">
          <div>
            <h3 className="font-bold text-lg">Forensic Scan</h3>
            <p className="text-sm text-gray-500">Find <strong>anything</strong> and <strong>everything</strong> wrong with a domain. Full stack diagnosis — DNS, ports, SSL, headers, performance, availability, redirects, email auth. Root-cause pinpointed automatically.</p>
          </div>
        </div>
        <div className="flex gap-3">
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") runNuclear(); }}
            placeholder={PLATFORM_SITE_URL}
            className="flex-1 px-4 py-3 rounded-xl border border-gray-300 bg-white text-gray-900 placeholder:text-gray-400 focus:border-[var(--gt-admin-sky)] focus:outline-none focus:ring-1 focus:ring-[var(--gt-admin-sky)]/30 text-sm"
          />
          <button
            onClick={runNuclear}
            disabled={scanning}
            className="btn-primary px-6 py-3 text-sm font-bold disabled:opacity-50"
          >
            {scanning ? "Scanning..." : "Forensic Scan"}
          </button>
        </div>
        {error && <p role="alert" className="text-gray-900 font-medium text-sm mt-3">{error}</p>}
      </div>

      {scanning && (
        <div className="rounded-xl bg-white border border-gray-200 shadow-sm p-8 text-center">
          <div className="w-10 h-10 border-2 border-gray-900 border-t-transparent rounded-full animate-spin mx-auto mb-4" />
          <p className="font-bold">Running full-stack diagnosis...</p>
          <p className="text-xs text-gray-500 mt-1">DNS · Ports · SSL · Headers · Performance · Redirects · Email</p>
        </div>
      )}

      {result && !scanning && (
        <>
          {/* Diagnosis */}
          <div className="rounded-xl bg-white border border-gray-200 shadow-sm p-6 mb-4 border-l-4 border-l-gray-900">
            <h3 className="font-bold mb-3">Diagnosis</h3>
            {diagnosis.map((d, i) => (
              <p key={i} className={`text-sm mb-1 ${d.startsWith("ROOT CAUSE") ? "text-gray-900 font-bold" : d.startsWith("FIX") ? "text-[var(--gt-admin-sky)] font-medium" : "text-gray-800"}`}>
                {d}
              </p>
            ))}
            <div className="mt-4 grid grid-cols-4 gap-2 text-center">
              <div className="p-3 bg-gray-100 rounded-lg border border-gray-300">
                <div className="text-2xl font-bold text-gray-900">{summary?.errors ?? 0}</div>
                <div className="text-xs text-gray-500">Errors</div>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-200">
                <div className="text-2xl font-bold text-gray-700">{summary?.warnings ?? 0}</div>
                <div className="text-xs text-gray-500">Warnings</div>
              </div>
              <div className="p-3 bg-[var(--gt-admin-sel)] rounded-lg border border-[var(--gt-admin-lit-line)]">
                <div className="text-2xl font-bold text-[var(--gt-admin-sky)]">{summary?.passes ?? 0}</div>
                <div className="text-xs text-gray-500">Passes</div>
              </div>
              <div className="p-3 bg-gray-50 rounded-lg border border-gray-200">
                <div className="text-2xl font-bold text-gray-700">{summary?.total ?? 0}</div>
                <div className="text-xs text-gray-500">Total Checks</div>
              </div>
            </div>
            {(summary?.errors ?? 0) + (summary?.warnings ?? 0) > 0 && (
              <div className="mt-5">
                <button
                  onClick={fixEverything}
                  disabled={fixing}
                  className="btn-primary w-full py-4 text-base font-bold disabled:opacity-50"
                >
                  {fixing ? "Generating fix plan..." : "Fix Everything Automatically"}
                </button>
                <p className="text-xs text-gray-400 text-center mt-2">
                  Generates ready-to-apply fixes for every issue found. Code fixes go to a PR; config fixes produce Vercel/Nginx/DNS snippets.
                </p>
              </div>
            )}
          </div>

          {/* Fixes */}
          {fixResult && (
            <div className="rounded-xl bg-white border border-gray-200 shadow-sm p-5 mb-4">
              {fixResult.fixes && Object.keys(fixResult.fixes as Record<string, unknown>).length > 0 ? (
                <NuclearFixSnippets fixResult={fixResult} />
              ) : (
                <div>
                  <h3 className="font-bold mb-2 text-gray-900">No config snippets for these findings</h3>
                  <p className="text-sm text-gray-600">
                    The snippet generator had nothing to offer for these findings, and nothing was run on any server.
                  </p>
                </div>
              )}
            </div>
          )}

          {/* Findings by category */}
          {(() => {
            const byCategory = findings.reduce((acc: Record<string, NuclearFinding[]>, f) => {
              (acc[f.category] = acc[f.category] || []).push(f);
              return acc;
            }, {});
            return Object.entries(byCategory).map(([cat, items]) => (
              <div key={cat} className="rounded-xl bg-white border border-gray-200 shadow-sm p-4 mb-3">
                <h4 className="font-bold text-sm mb-2 text-gray-800">{cat}</h4>
                <div className="space-y-1">
                  {items.map((f, i) => (
                    <div key={i} className="flex items-start gap-2 text-xs">
                      <span className={`font-bold shrink-0 w-16 ${
                        f.severity === "error" ? "text-gray-900" :
                        f.severity === "warning" ? "text-gray-600" :
                        f.severity === "pass" ? "text-[var(--gt-admin-sky)]" :
                        "text-gray-400"
                      }`}>{f.severity.toUpperCase()}</span>
                      <span className="font-medium shrink-0 min-w-35 text-gray-700">{f.title}</span>
                      <span className="text-gray-400">{f.detail}</span>
                    </div>
                  ))}
                </div>
              </div>
            ));
          })()}
        </>
      )}
    </>
  );
}
