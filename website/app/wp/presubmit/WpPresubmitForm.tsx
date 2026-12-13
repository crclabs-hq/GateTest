"use client";
import { useState, type FormEvent } from "react";
import { customerApiError } from "@/app/lib/api-error";
import { customerDetail } from "@/app/lib/not-checked-copy";

interface Finding { ruleId: string; file: string; line: number; blocking: boolean; message: string; remediation: string | null; guideline: string | null }
interface PresubmitResult { status: "PASSED" | "ADVISORY" | "BLOCKED" | "NOT CHECKED"; headers: { pluginName: string | null; version: string | null } | null; summary: { phpFiles: number; blocking: number; advisory: number; notChecked: number }; findings: Finding[]; notChecked: Array<{ path: string; note: string }> }

export function WpPresubmitForm() {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [result, setResult] = useState<PresubmitResult | null>(null);

  async function onSubmit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    if (!file) { setNotice("Choose a WordPress plugin .zip archive first."); return; }
    if (!/\.zip$/i.test(file.name)) { setNotice("Only .zip plugin archives are accepted."); return; }
    if (file.size > 10 * 1024 * 1024) { setNotice("The selected .zip exceeds the 10 MiB upload limit."); return; }
    setBusy(true); setNotice(null); setResult(null);
    try {
      const fd = new FormData(); fd.append("file", file);
      const res = await fetch("/api/wp/presubmit", { method: "POST", body: fd });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || typeof body.status !== "string") { setNotice(customerApiError(body, "Upload could not be checked. Verify the .zip archive and try again.")); return; }
      setResult(body as PresubmitResult);
    } catch { setNotice("Network failure while uploading the archive. Please try again."); } finally { setBusy(false); }
  }

  return (
    <div>
      <form onSubmit={onSubmit} noValidate>
        <label htmlFor="wp-presubmit-zip" className="mk-prose" style={{ display: "block", fontWeight: 600, marginBottom: 8 }}>Plugin release archive (.zip, up to 10 MiB)</label>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "center" }}>
          <input id="wp-presubmit-zip" name="file" type="file" accept=".zip,application/zip" aria-describedby={notice ? "wp-presubmit-alert" : undefined} onChange={(e) => { setFile(e.target.files?.[0] ?? null); setNotice(null); }} />
          <button type="submit" className="btn-cta" disabled={busy}>{busy ? "Checking archive..." : "Check plugin ZIP"}</button>
        </div>
        {notice && <p id="wp-presubmit-alert" role="alert" className="mk-prose" style={{ marginTop: 12, color: "var(--bad, #b91c1c)" }}>{notice}</p>}
      </form>
      {result && (
        <div style={{ marginTop: 20 }}>
          <p className="mk-prose"><strong>Verdict: {result.status}</strong>{result.headers?.pluginName ? ` — ${result.headers.pluginName}${result.headers.version ? ` v${result.headers.version}` : ""}` : ""}{` (${result.summary.phpFiles} PHP files · ${result.summary.blocking} blocking · ${result.summary.advisory} advisory · ${result.summary.notChecked} not checked)`}</p>
          {result.findings.map((f, i) => (
            <div key={`${f.ruleId}-${f.file}-${f.line}-${i}`} className="mk-card" style={{ marginTop: 10 }}>
              <p className="mk-prose"><strong>{f.blocking ? "BLOCKED" : "ADVISORY"}</strong> · <code>{f.ruleId}</code> · <code>{f.file}:{f.line}</code></p>
              <p className="mk-prose" style={{ marginTop: 4 }}>{customerDetail(f.message)}</p>
              {f.guideline && <p className="mk-src" style={{ marginTop: 4 }}>Guideline: {f.guideline}</p>}
              {f.remediation && <p className="mk-prose" style={{ marginTop: 4 }}><strong>Fix: </strong>{customerDetail(f.remediation)}</p>}
            </div>
          ))}
          {result.notChecked.map((n, i) => <p key={`${n.path}-${i}`} className="mk-prose" style={{ marginTop: 8 }}><strong>NOT CHECKED</strong> · <code>{n.path}</code>: {n.note}</p>)}
        </div>
      )}
    </div>
  );
}
