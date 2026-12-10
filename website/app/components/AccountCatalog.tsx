"use client";

import { useState } from "react";
import { PanelMessage } from "@/app/components/panel/PanelParts";
import { customerHostedFailure } from "@/app/lib/api-error";

export interface CatalogItem {
  id: string; name: string; priceLine: string; interval: "month" | "year" | null;
  includes: string[]; state: "cart" | "contact" | "waitlist" | "elsewhere"; owned: boolean;
}
export interface CatalogGroup { id: string; title: string; items: CatalogItem[] }

/**
 * The catalog and cart on /account (GT-C.8). The cart is client state of SKU ids only: the server
 * re-derives every price from the catalog. With an active pack subscription a monthly pack is added
 * to it (prorated); everything else goes through one checkout session.
 */
/** A failed call, carrying only the authored sentence (never the server's error text). */
class PostFailure extends Error { constructor(readonly text: string) { super("request failed"); } }
const failureText = (e: unknown) => (e instanceof PostFailure ? e.text : "The request did not complete. Try again later.");

export interface AuditCredit { sku: string; name: string; count: number }

export function AccountCatalog({ groups, salesPaused, hasSubscription, supportEmail, credits = [] }: {
  groups: CatalogGroup[]; salesPaused: boolean; hasSubscription: boolean; supportEmail: string; credits?: AuditCredit[];
}) {
  const [targets, setTargets] = useState<Record<string, string>>({});
  const [ran, setRan] = useState<string | null>(null);
  const [cart, setCart] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const all = groups.flatMap((g) => g.items);
  const picked = cart.map((id) => all.find((i) => i.id === id)).filter((i): i is CatalogItem => Boolean(i));
  const toggle = (id: string) => setCart((c) => (c.includes(id) ? c.filter((x) => x !== id) : [...c, id]));

  async function post(url: string, body: unknown) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new PostFailure(customerHostedFailure(res.status, data));
    return data;
  }

  async function runAudit(sku: string) {
    setBusy(true); setError(null); setRan(null);
    try {
      await post("/api/account/audits/redeem", { sku, target: targets[sku] || "" });
      setRan(sku);
      setTimeout(() => window.location.reload(), 1200);
    } catch (e) {
      setError(failureText(e));
      setBusy(false);
    }
  }

  async function checkout() {
    setBusy(true); setError(null);
    const added: string[] = [];
    try {
      const addOns = hasSubscription ? picked.filter((i) => i.interval) : [];
      for (const i of addOns) { await post("/api/account/packs/add-on", { sku: i.id }); added.push(i.name); }
      const rest = picked.filter((i) => !addOns.includes(i)).map((i) => i.id);
      if (rest.length) {
        const data = await post("/api/checkout", { skus: rest });
        window.location.assign(data.checkoutUrl);
        return;
      }
      window.location.reload();
    } catch (e) {
      setError(`${added.length ? `Already added and billed (prorated): ${added.join(", ")}. ` : ""}${failureText(e)}${added.length ? " Reload to see your packs before retrying." : ""}`);
      setBusy(false);
    }
  }

  return (
    <div>
      {salesPaused && <PanelMessage>Purchases are paused right now. You can browse the catalog; nothing can be added to the cart.</PanelMessage>}
      {credits.length > 0 && (
        <section className="glass-card rp-card cp-card" aria-label="Audit credits">
          <h2 className="cp-sub">Audit credits</h2>
          <ul className="cp-links">
            {credits.map((c) => (
              <li key={c.sku} data-credit={c.sku}>
                <div><b>{c.name}</b> <span className="cp-mono">{c.count} unspent</span></div>
                <label>Repository URL
                  <input type="url" value={targets[c.sku] || ""} onChange={(e) => setTargets({ ...targets, [c.sku]: e.target.value })} placeholder="https://github.com/owner/repo" />
                </label>
                <button type="button" className="rp-btn" disabled={busy || !(targets[c.sku] || "").trim()} onClick={() => runAudit(c.sku)}>Run this audit</button>
              </li>
            ))}
          </ul>
          {ran && <PanelMessage>Audit queued. One credit spent.</PanelMessage>}
        </section>
      )}
      {groups.map((g) => (
        <section key={g.id} className="glass-card rp-card cp-card" aria-label={g.title}>
          <h2 className="cp-sub">{g.title}</h2>
          <ul className="cp-links">
            {g.items.map((i) => (
              <li key={i.id} data-sku={i.id} data-state={i.state}>
                <div>
                  <b>{i.name}</b> <span className="cp-mono">{i.priceLine}</span>
                  <span className="d">{i.includes.join(" · ")}</span>
                </div>
                {i.owned ? <span>Active on your account</span>
                  : i.state === "cart" ? (
                    <button type="button" className="rp-btn" disabled={salesPaused || busy} aria-pressed={cart.includes(i.id)} onClick={() => toggle(i.id)}>
                      {cart.includes(i.id) ? "Remove" : "Add to cart"}
                    </button>
                  ) : i.state === "contact" ? <a href={`mailto:${supportEmail}?subject=${encodeURIComponent(i.name)}`}>Contact sales</a>
                  : i.state === "waitlist" ? <span>Waitlist</span>
                  : <a href="/pricing">Subscribe on the pricing page</a>}
              </li>
            ))}
          </ul>
        </section>
      ))}
      <section className="glass-card rp-card cp-card" aria-label="Cart">
        <h2 className="cp-sub">Cart</h2>
        {picked.length === 0 ? <p className="cp-sub">Nothing in the cart yet.</p> : (
          <ul className="cp-links">{picked.map((i) => <li key={i.id}><b>{i.name}</b> <span className="cp-mono">{i.priceLine}</span></li>)}</ul>
        )}
        {error && <PanelMessage role="alert" tone="found">{error}</PanelMessage>}
        <button type="button" className="rp-btn" disabled={salesPaused || busy || picked.length === 0} onClick={checkout}>
          {busy ? "Working" : hasSubscription ? "Add to subscription and check out" : "Check out"}
        </button>
      </section>
    </div>
  );
}
