"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { customerApiError } from "@/app/lib/api-error";
import { PanelHead, PanelMessage, PanelShell, SkeletonRows, StateCard } from "@/app/components/panel/PanelParts";

interface Client { id: string; name: string; logoUrl: string | null; repos: string[]; scans: number }
type Load = "loading" | "signedOut" | "failed" | "ready";

const API = "/api/account/clients";
const thisMonth = () => new Date().toISOString().slice(0, 7);

/**
 * /account/clients: an agency groups repos into named clients (logo and name brand each export),
 * sees each client's scan count for a month, and downloads a branded report. Counts are read from
 * existing scan rows; nothing here touches billing.
 */
export default function ClientsPage() {
  const [period, setPeriod] = useState(thisMonth());
  const [load, setLoad] = useState<Load>("loading");
  const [clients, setClients] = useState<Client[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [logoUrl, setLogoUrl] = useState("");
  const [repos, setRepos] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [attempt, setAttempt] = useState(0);
  const refresh = () => setAttempt((n) => n + 1);
  useEffect(() => {
    fetch(`${API}?period=${encodeURIComponent(period)}`)
      .then(async (res) => {
        if (res.status === 401) return setLoad("signedOut");
        const data = await res.json().catch(() => null); // error-ok: a non-JSON body is the "failed" state below
        if (!res.ok || !Array.isArray(data?.clients)) return setLoad("failed");
        setClients(data.clients);
        setLoad("ready");
      })
      .catch(() => setLoad("failed"));
  }, [period, attempt]);

  const reset = () => { setEditing(null); setName(""); setLogoUrl(""); setRepos(""); };

  async function send(method: "POST" | "PUT" | "DELETE", body: Record<string, unknown>) {
    setBusy(true);
    setMessage(null);
    try {
      const res = await fetch(API, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await res.json().catch(() => null); // error-ok: handled by the generic message below
      if (!res.ok) return setMessage(customerApiError(data, "Could not save the client."));
      reset();
      refresh();
    } catch {
      setMessage("Could not reach GateTest. Try again shortly.");
    } finally {
      setBusy(false);
    }
  }

  const save = () => {
    const list = repos.split(/\s+/).filter(Boolean);
    void send(editing ? "PUT" : "POST", { id: editing, name, logoUrl, repos: list });
  };

  if (load === "loading") return <PanelShell width="narrow"><SkeletonRows rows={3} label="Loading clients" /></PanelShell>;
  if (load === "signedOut") {
    return (
      <PanelShell width="center">
        <StateCard kind="signedOut" as="h1" centered title="Sign in to GateTest"
          actions={<Link href="/login?next=%2Faccount%2Fclients" className="btn-primary rp-btn">Sign in</Link>}>
          <p>Sign in to manage your clients.</p>
        </StateCard>
      </PanelShell>
    );
  }
  if (load === "failed") {
    return (
      <PanelShell width="center">
        <StateCard kind="error" as="h1" centered title="Clients could not be read"
          actions={<button type="button" className="btn-primary rp-btn" onClick={() => { setLoad("loading"); refresh(); }}>Try again</button>}>
          <p>Nothing was changed. Your clients are not shown because they could not be read.</p>
        </StateCard>
      </PanelShell>
    );
  }

  return (
    <PanelShell width="narrow">
      <PanelHead title="Clients" size="md" sub="Group repositories into branded clients and export a report for each."
        actions={<input type="month" aria-label="Period" value={period} onChange={(e) => e.target.value && setPeriod(e.target.value)} />} />
      {message && <PanelMessage tone="found" role="alert">{message}</PanelMessage>}
      <div className="glass-card rp-card cp-form">
        <label>Client name<input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
        <label>Logo URL (https)<input value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} /></label>
        <label>Repositories (one URL per line)<textarea rows={4} value={repos} onChange={(e) => setRepos(e.target.value)} /></label>
        <button type="button" className="btn-primary rp-btn" disabled={busy || !name.trim()} onClick={save}>
          {editing ? "Save client" : "Add client"}
        </button>
        {editing && <button type="button" className="rp-btn" onClick={reset}>Cancel</button>}
      </div>
      {clients.length === 0 ? (
        <StateCard kind="empty" title="No clients yet"><p>Add a client above to group its repositories.</p></StateCard>
      ) : (
        clients.map((c) => (
          <div key={c.id} className="glass-card rp-card cp-card">
            <h2>{c.name}</h2>
            <p>{c.scans} scans in {period} · {c.repos.length} repositories</p>
            <div className="cp-acts">
              <a className="rp-btn" href={`${API}?report=${c.id}&period=${period}`}>Export report</a>
              <button type="button" className="rp-btn" onClick={() => { setEditing(c.id); setName(c.name); setLogoUrl(c.logoUrl ?? ""); setRepos(c.repos.join("\n")); }}>Edit</button>
              <button type="button" className="rp-btn" disabled={busy} onClick={() => { if (window.confirm(`Remove ${c.name}? Its repositories are not deleted.`)) void send("DELETE", { id: c.id }); }}>Remove</button>
            </div>
          </div>
        ))
      )}
    </PanelShell>
  );
}
