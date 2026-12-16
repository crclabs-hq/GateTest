"use client";

import { useEffect, useState } from "react";
import { customerApiError } from "@/app/lib/api-error";
import { PanelHead, PanelMessage, SkeletonRows, StateCard } from "@/app/components/panel/PanelParts";

interface Client { id: string; name: string; logoUrl: string | null; repos: string[]; scans: number }
type Load = "loading" | "failed" | "ready";

const API = "/api/account/clients";
const thisMonth = () => new Date().toISOString().slice(0, 7);

/** Section of /account: group repos into branded clients, see monthly scan counts, export a report. */
export default function ClientsSection() {
  const [period, setPeriod] = useState(thisMonth());
  const [load, setLoad] = useState<Load>("loading");
  const [clients, setClients] = useState<Client[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState(""), [logoUrl, setLogoUrl] = useState(""), [repos, setRepos] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false), [attempt, setAttempt] = useState(0);
  const refresh = () => setAttempt((n) => n + 1);
  useEffect(() => {
    fetch(`${API}?period=${encodeURIComponent(period)}`)
      .then(async (res) => {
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

  const save = () => void send(editing ? "PUT" : "POST", { id: editing, name, logoUrl, repos: repos.split(/\s+/).filter(Boolean) });

  if (load === "loading") return <SkeletonRows rows={3} label="Loading clients" />;
  if (load !== "ready") {
    return <StateCard kind="error" title="Clients could not be read"
      actions={<button type="button" className="btn-primary rp-btn" onClick={() => { setLoad("loading"); refresh(); }}>Try again</button>}>
      <p>Nothing was changed. Your clients are not shown because they could not be read.</p></StateCard>;
  }

  return (
    <section className="space-y-4">
      <PanelHead title="Clients" size="md" as="h2" sub="Group repositories into branded clients and export a report for each."
        actions={<input type="month" className="rp-field min-h-[44px]! w-auto!" aria-label="Period" value={period} onChange={(e) => e.target.value && setPeriod(e.target.value)} />} />
      {message && <PanelMessage tone="found" role="alert">{message}</PanelMessage>}
      <div className="glass-card rp-card cp-form space-y-4">
        <label className="block space-y-1.5 text-sm font-medium text-foreground">Client name<input className="rp-field min-h-[44px]!" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} /></label>
        <label className="block space-y-1.5 text-sm font-medium text-foreground">Logo URL (https)<input className="rp-field min-h-[44px]!" value={logoUrl} onChange={(e) => setLogoUrl(e.target.value)} /></label>
        <label className="block space-y-1.5 text-sm font-medium text-foreground">Repositories (one URL per line)<textarea className="rp-field py-2.5! min-h-[96px]!" rows={4} value={repos} onChange={(e) => setRepos(e.target.value)} /></label>
        <div className="cp-acts pt-1">
          <button type="button" className="btn-primary rp-btn min-h-[44px]! w-full sm:w-auto!" disabled={busy || !name.trim()} onClick={save}>{editing ? "Save client" : "Add client"}</button>
          {editing && <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto!" onClick={reset}>Cancel</button>}
        </div>
      </div>
      {clients.length === 0 ? (
        <StateCard kind="empty" title="No clients yet"><p>Add a client above to group its repositories.</p></StateCard>
      ) : (
        clients.map((c) => (
          <div key={c.id} className="glass-card rp-card cp-card p-6 space-y-3">
            <h3 className="text-base font-semibold text-foreground m-0">{c.name}</h3>
            <p className="text-sm text-foreground-secondary m-0">{c.scans} scans in {period} · {c.repos.length} repositories</p>
            <div className="cp-acts">
              <a className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" href={`${API}?report=${c.id}&period=${period}`}>Export report</a>
              <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" onClick={() => { setEditing(c.id); setName(c.name); setLogoUrl(c.logoUrl ?? ""); setRepos(c.repos.join("\n")); }}>Edit</button>
              <button type="button" className="btn-secondary rp-btn min-h-[44px]! w-full sm:w-auto" disabled={busy} onClick={() => { if (window.confirm(`Remove ${c.name}? Its repositories are not deleted.`)) void send("DELETE", { id: c.id }); }}>Remove</button>
            </div>
          </div>
        ))
      )}
    </section>
  );
}
