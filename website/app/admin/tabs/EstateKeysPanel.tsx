"use client";

import { useState, useEffect, useCallback } from "react";
import { CopyButton } from "../_ui/CopyId";
import { useAdminStepUp } from "../useAdminStepUp";

// "Estate keys": complimentary licensed-module (No-Slop) API keys for estate
// products such as Zoobicon, issued without Stripe. Every issue and revoke is
// step-up gated and written to the admin audit trail (api/admin/estate-keys).

interface EstateKeyRow {
  id: string;
  org: string;
  label: string;
  issuedBy: string | null;
  source: string;
  status: string;
  keyHint: string;
  createdAt: string;
}

interface IssuedKey {
  org: string;
  label: string;
  plaintext_key: string;
}

async function readJsonBody(res: Response): Promise<Record<string, unknown>> {
  try {
    const d = await res.json();
    return d && typeof d === "object" ? (d as Record<string, unknown>) : {};
  } catch { /* error-ok — non-JSON body; the caller still reports res.status */
    return {};
  }
}

function failure(res: Response, data: Record<string, unknown>): string {
  return `HTTP ${res.status}: ${String(data.error || data.message || res.statusText || "no reason given")}`;
}

const inputClass =
  "px-4 py-3 rounded-xl border border-gray-300 bg-white text-gray-900 placeholder:text-gray-400 focus:border-[var(--gt-admin-sky)] focus:outline-none focus:ring-1 focus:ring-[var(--gt-admin-sky)]/30 text-sm";

export function EstateKeysPanel() {
  const { fetchStep, dialog } = useAdminStepUp("issue or revoke an estate key");
  const [rows, setRows] = useState<EstateKeyRow[] | null>(null);
  const [org, setOrg] = useState("");
  const [label, setLabel] = useState("");
  const [issued, setIssued] = useState<IssuedKey | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/estate-keys");
      const data = await readJsonBody(res);
      if (!res.ok) {
        setLoadError(`Could not load estate keys — ${failure(res, data)}`);
        return;
      }
      setLoadError("");
      setRows(Array.isArray(data.keys) ? (data.keys as EstateKeyRow[]) : []);
    } catch (err) {
      setLoadError(`Could not load estate keys — ${err instanceof Error ? err.message : "network error"}`);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function issue() {
    setError("");
    setIssued(null);
    if (!org.trim() || !label.trim()) {
      setError("Org and label are both required");
      return;
    }
    try {
      const res = await fetchStep("/api/admin/estate-keys", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ org: org.trim(), label: label.trim() }),
      });
      const data = await readJsonBody(res);
      if (!res.ok) {
        setError(failure(res, data));
        return;
      }
      setIssued(data as unknown as IssuedKey);
      setOrg("");
      setLabel("");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to issue key");
    }
  }

  async function revoke(row: EstateKeyRow) {
    if (!confirm(`Revoke ${row.label} (${row.keyHint})? This cannot be undone.`)) return;
    setError("");
    try {
      const res = await fetchStep(`/api/admin/estate-keys?id=${encodeURIComponent(row.id)}`, { method: "DELETE" });
      if (!res.ok) setError(`Revoke failed — ${failure(res, await readJsonBody(res))}. The key is still active.`);
    } catch (err) {
      setError(`Revoke failed — ${err instanceof Error ? err.message : "network error"}. The key may still be active.`);
    }
    await load();
  }

  return (
    <div className="rounded-xl bg-white border border-gray-200 shadow-sm p-6 space-y-4">
      {dialog}
      <div>
        <h2 className="text-lg font-bold mb-1">Estate keys</h2>
        <p className="text-xs text-gray-500">
          Complimentary No-Slop Gate key for an estate product, no Stripe. Set it as{" "}
          <code className="font-mono">GATETEST_API_KEY</code> in that product. Shown once; every issue and revoke is audited.
        </p>
      </div>
      <div className="grid sm:grid-cols-[1fr,1fr,auto] gap-3">
        <input type="text" value={org} onChange={(e) => setOrg(e.target.value)} placeholder="Org (e.g. zoobicon)" aria-label="Org" className={inputClass} />
        <input type="text" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Label (e.g. Zoobicon production)" aria-label="Label" className={inputClass} />
        <button onClick={issue} className="btn-primary px-6 py-3 text-sm">Issue key</button>
      </div>
      {error && <p role="alert" className="text-danger text-sm">{error}</p>}
      {issued && (
        <div className="p-4 border-l-4 border-l-[var(--gt-admin-blue-mark)] bg-[var(--gt-admin-sel)] rounded">
          <p className="text-sm font-bold text-[var(--gt-admin-sky)] mb-1">Key issued — copy it now, it is shown once.</p>
          <p className="text-xs text-[var(--gt-admin-sky)] mb-2"><strong>{issued.label}</strong> · {issued.org}</p>
          <div className="flex items-center gap-2">
            <code className="flex-1 font-mono text-xs bg-white border border-gray-200 rounded px-3 py-2 break-all text-gray-800">{issued.plaintext_key}</code>
            <CopyButton text={issued.plaintext_key} ariaLabel="Copy the new estate key" />
          </div>
        </div>
      )}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-gray-100 bg-gray-50">
              <th className="text-left px-4 py-3 font-medium text-gray-400">Label</th>
              <th className="text-left px-4 py-3 font-medium text-gray-400">Org</th>
              <th className="text-left px-4 py-3 font-medium text-gray-400">Key</th>
              <th className="text-left px-4 py-3 font-medium text-gray-400">Source</th>
              <th className="text-left px-4 py-3 font-medium text-gray-400">Created</th>
              <th className="text-left px-4 py-3 font-medium text-gray-400">Status</th>
              <th className="text-right px-4 py-3 font-medium text-gray-400">Action</th>
            </tr>
          </thead>
          <tbody>
            {loadError ? (
              <tr><td colSpan={7} role="alert" className="p-6 text-center text-danger">{loadError}</td></tr>
            ) : rows === null ? (
              <tr><td colSpan={7} className="p-6 text-center text-gray-400">Loading...</td></tr>
            ) : rows.length === 0 ? (
              <tr><td colSpan={7} className="p-6 text-center text-gray-400">No estate keys issued yet.</td></tr>
            ) : (
              rows.map((r) => (
                <tr key={r.id} className="border-b border-gray-100 last:border-0">
                  <td className="px-4 py-3 text-gray-900 font-medium">{r.label}</td>
                  <td className="px-4 py-3 text-gray-700">{r.org}</td>
                  <td className="px-4 py-3 font-mono text-xs text-gray-600">{r.keyHint}</td>
                  <td className="px-4 py-3 text-gray-700">{r.source}</td>
                  <td className="px-4 py-3 text-xs text-gray-400">{new Date(r.createdAt).toLocaleString()}</td>
                  <td className="px-4 py-3">
                    <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-semibold ${r.status === "active" ? "bg-[var(--gt-admin-sel)] text-[var(--gt-admin-sky)]" : "bg-gray-100 text-gray-500"}`}>{r.status}</span>
                  </td>
                  <td className="px-4 py-3 text-right">
                    {r.status === "active" && (
                      <button onClick={() => revoke(r)} className="text-xs text-danger hover:underline">revoke</button>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
