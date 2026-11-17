"use client";

/**
 * /admin/support — the support agent's cost, volume, satisfaction and
 * escalations, and its model control. Reads GET /api/admin/support
 * (admin-gated); the control is POST /api/admin/support { model }.
 *
 * Honest states: a section the server could not read says "not checked"
 * with the reason, never zeros; the model is shown as answering only when
 * the control is on AND the daily cap is configured AND a key is present —
 * the same three things the budget gate checks first.
 */

import { useCallback, useEffect, useState } from "react";

interface Section { state: "ok" | "not_checked"; reason?: string }
interface RouteCost { calls: number; tokensIn: number; tokensOut: number; usd: number }
interface CostWindow { routes: Record<string, RouteCost>; calls: number; usd: number }
interface Report {
  ok: boolean;
  error?: string;
  generatedAt?: string;
  config?: Section & {
    dailyCapUsd: number | null; dailyCap: string; callCaps: { perConversation: number; perIpPerDay: number } | string;
    control: { value: string; updatedAt?: string; updatedBy?: string }; modelOn: boolean; apiKeyPresent: boolean;
    heldTodayMicros: number; bookedTodayMicros: number; envNames: string[]; retention: string;
  };
  cost?: Section & { today: CostWindow; d7: CostWindow; d30: CostWindow };
  volume?: Section & { conversationsToday: number; conversations30d: number; messages30d: number; byState: Array<{ state: string; channel: string; n: number }> };
  satisfaction?: Section & { d7: { up: number; down: number; rated: number }; d30: { up: number; down: number; rated: number } };
  escalations?: Section & {
    byReason: Array<{ reason: string; ticket: string; n: number }>;
    recent: Array<{ id: string; at: string; channel: string; reason: string; ticket: string; signedIn: boolean; firstMessage: string | null }>;
  };
}

const usd = (n: number) => `$${n.toFixed(4)}`;

function NotChecked({ s }: { s?: Section }) {
  if (!s || s.state === "ok") return null;
  return <p className="text-xs font-semibold text-gray-900">Not checked: <span className="font-normal">{s.reason}</span></p>;
}

function Card({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border border-gray-200 bg-white p-4" aria-label={title}>
      <h2 className="text-sm font-semibold text-gray-900 mb-2">{title}</h2>
      {children}
    </section>
  );
}

async function fetchReport(): Promise<{ data?: Report; error?: string }> {
  try {
    const res = await fetch("/api/admin/support", { cache: "no-store" });
    const json = (await res.json()) as Report;
    if (res.status === 401) return { error: "Not signed in as admin. Sign in at /admin first." };
    if (!res.ok || !json.ok) return { error: json.error || `HTTP ${res.status}` };
    return { data: json };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Network error" };
  }
}

export default function AdminSupportPage() {
  const [data, setData] = useState<Report | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const apply = useCallback((r: { data?: Report; error?: string }) => {
    if (r.error) setError(r.error);
    else if (r.data) { setError(null); setData(r.data); }
  }, []);

  useEffect(() => {
    let cancelled = false;
    void fetchReport().then((r) => { if (!cancelled) apply(r); });
    return () => { cancelled = true; };
  }, [apply]);

  async function setModel(model: "on" | "off") {
    setBusy(true);
    try {
      const res = await fetch("/api/admin/support", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({ model }),
      });
      if (!res.ok) setError(`Could not change the control (HTTP ${res.status})`);
      else apply(await fetchReport());
    } finally {
      setBusy(false);
    }
  }

  const cfg = data?.config;
  const answering = Boolean(cfg && cfg.state === "ok" && cfg.modelOn && cfg.dailyCapUsd !== null && cfg.apiKeyPresent);

  return (
    <main className="gt-admin-page">
      <div className="max-w-6xl mx-auto space-y-6">
        <div className="flex items-baseline justify-between gap-4">
          <div>
            <h1 className="text-lg font-semibold text-gray-900">Support agent</h1>
            <p className="text-xs text-gray-500">Cost, volume, satisfaction and escalations. Every model call is booked in the usage ledger under support: routes.</p>
          </div>
          <a href="/admin" className="text-xs text-indigo-700 hover:underline">Back to admin</a>
        </div>

        {error && <p role="alert" className="rounded-lg border-2 border-gray-900 bg-white px-4 py-3 text-sm font-semibold text-gray-900">{error}</p>}
        {!error && !data && <p className="text-sm text-gray-500">Loading…</p>}

        {cfg && (
          <Card title="Model">
            <NotChecked s={cfg} />
            {cfg.state === "ok" && (
              <div className="space-y-2 text-xs text-gray-700">
                <p className={`font-semibold ${answering ? "text-[var(--gt-admin-sky)]" : "text-gray-900"}`}>
                  {answering ? "Answering with the model (within the caps below)." : "Not calling the model — answering from the fact sheet only and handing off to a person."}
                </p>
                <ul className="list-disc pl-5 space-y-1">
                  <li>Control: <span className="font-mono">{cfg.control.value}</span>{cfg.control.updatedBy ? ` (set by ${cfg.control.updatedBy})` : ""}</li>
                  <li>Daily cap: {cfg.dailyCapUsd !== null ? usd(cfg.dailyCapUsd) : cfg.dailyCap} <span className="text-gray-500">({cfg.envNames[0]})</span></li>
                  <li>Call caps: {typeof cfg.callCaps === "string" ? cfg.callCaps : `${cfg.callCaps.perConversation} per conversation, ${cfg.callCaps.perIpPerDay} per client per day`}</li>
                  <li>Platform key: {cfg.apiKeyPresent ? "present" : "missing"}</li>
                  <li>Conversation retention: {cfg.retention} <span className="text-gray-500">({cfg.envNames[3]})</span></li>
                  <li>Today: {usd(cfg.bookedTodayMicros / 1e6)} booked, {usd(cfg.heldTodayMicros / 1e6)} held by calls in flight</li>
                </ul>
                <div className="flex gap-2 pt-1">
                  <button type="button" disabled={busy || cfg.modelOn} onClick={() => void setModel("on")} className="rounded-md border border-gray-300 px-3 py-1 text-xs disabled:opacity-50">Turn model on</button>
                  <button type="button" disabled={busy || !cfg.modelOn} onClick={() => void setModel("off")} className="rounded-md border border-gray-300 px-3 py-1 text-xs disabled:opacity-50">Turn model off</button>
                </div>
              </div>
            )}
          </Card>
        )}

        {data?.cost && (
          <Card title="Cost (usage ledger, support: routes)">
            <NotChecked s={data.cost} />
            {data.cost.state === "ok" && (
              <table className="w-full text-xs">
                <thead><tr className="text-left text-gray-500"><th className="py-1 font-medium">Window</th><th className="py-1 font-medium text-right">Calls</th><th className="py-1 font-medium text-right">First tier</th><th className="py-1 font-medium text-right">Escalation</th><th className="py-1 font-medium text-right">Total</th></tr></thead>
                <tbody>
                  {(["today", "d7", "d30"] as const).map((w) => {
                    const c = data.cost![w];
                    return (
                      <tr key={w} className="border-t border-gray-100">
                        <td className="py-1">{w === "today" ? "Today (UTC)" : w === "d7" ? "7 days" : "30 days"}</td>
                        <td className="py-1 text-right tabular-nums">{c.calls}</td>
                        <td className="py-1 text-right tabular-nums">{usd(c.routes["support:answer"]?.usd ?? 0)}</td>
                        <td className="py-1 text-right tabular-nums">{usd(c.routes["support:escalate"]?.usd ?? 0)}</td>
                        <td className="py-1 text-right tabular-nums font-semibold">{usd(c.usd)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </Card>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          {data?.volume && (
            <Card title="Volume">
              <NotChecked s={data.volume} />
              {data.volume.state === "ok" && (
                <ul className="text-xs text-gray-700 space-y-1">
                  <li>Conversations today: {data.volume.conversationsToday}</li>
                  <li>Conversations, 30 days: {data.volume.conversations30d}</li>
                  <li>Messages, 30 days: {data.volume.messages30d}</li>
                  {data.volume.byState.map((r) => <li key={`${r.state}-${r.channel}`} className="font-mono">{r.channel} · {r.state}: {r.n}</li>)}
                </ul>
              )}
            </Card>
          )}
          {data?.satisfaction && (
            <Card title="Satisfaction">
              <NotChecked s={data.satisfaction} />
              {data.satisfaction.state === "ok" && (
                <ul className="text-xs text-gray-700 space-y-1">
                  <li>7 days: <span className="text-[var(--gt-admin-sky)]">{data.satisfaction.d7.up} up</span> · <span className="font-semibold">{data.satisfaction.d7.down} down</span></li>
                  <li>30 days: <span className="text-[var(--gt-admin-sky)]">{data.satisfaction.d30.up} up</span> · <span className="font-semibold">{data.satisfaction.d30.down} down</span></li>
                </ul>
              )}
            </Card>
          )}
        </div>

        {data?.escalations && (
          <Card title="Escalations">
            <NotChecked s={data.escalations} />
            {data.escalations.state === "ok" && (
              <div className="space-y-3">
                <ul className="text-xs text-gray-700 space-y-1">
                  {data.escalations.byReason.length === 0 && <li>No hand-offs in the last 30 days.</li>}
                  {data.escalations.byReason.map((r) => <li key={`${r.reason}-${r.ticket}`} className="font-mono">{r.reason} · ticket {r.ticket}: {r.n}</li>)}
                </ul>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead><tr className="text-left text-gray-500 bg-gray-50"><th className="px-2 py-1 font-medium">When</th><th className="px-2 py-1 font-medium">Reason</th><th className="px-2 py-1 font-medium">Ticket</th><th className="px-2 py-1 font-medium">Signed in</th><th className="px-2 py-1 font-medium">First message (redacted)</th><th className="px-2 py-1 font-medium">Conversation</th></tr></thead>
                    <tbody>
                      {data.escalations.recent.map((r) => (
                        <tr key={r.id} className="border-t border-gray-100 align-top">
                          <td className="px-2 py-1 whitespace-nowrap">{new Date(r.at).toLocaleString()}</td>
                          <td className="px-2 py-1 font-mono">{r.reason}</td>
                          <td className={`px-2 py-1 font-mono ${r.ticket === "failed" ? "font-semibold underline" : ""}`}>{r.ticket}</td>
                          <td className="px-2 py-1">{r.signedIn ? "yes" : "no"}</td>
                          <td className="px-2 py-1 max-w-md break-words">{r.firstMessage ?? "—"}</td>
                          <td className="px-2 py-1 font-mono text-gray-500">{r.id}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </Card>
        )}
        {data?.generatedAt && <p className="text-2xs text-gray-400">Generated {new Date(data.generatedAt).toLocaleString()}</p>}
      </div>
    </main>
  );
}
