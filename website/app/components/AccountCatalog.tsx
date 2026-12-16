"use client";

import { useState } from "react";
import { PanelMessage } from "@/app/components/panel/PanelParts";
import { customerHostedFailure } from "@/app/lib/api-error";

export interface CatalogItem {
  id: string; name: string; priceLine: string; interval: "month" | "year" | null;
  includes: string[]; state: "cart" | "contact" | "waitlist" | "elsewhere"; owned: boolean;
}
export interface CatalogGroup { id: string; title: string; items: CatalogItem[] }
export interface AuditCredit { sku: string; name: string; count: number }

/**
 * The catalog and cart on /account (GT-C.8). Client cart stores SKU ids only; the server re-derives
 * every price from the catalog. With an active pack subscription a monthly pack is added (prorated).
 */
class PostFailure extends Error { constructor(readonly text: string) { super("request failed"); } }
const failureText = (e: unknown) => (e instanceof PostFailure ? e.text : "The request did not complete. Try again later.");

const ACTIVE_BORDER = { borderColor: "color-mix(in srgb, var(--sky) 55%, transparent)" };
const INSET_SURFACE = { background: "color-mix(in srgb, var(--ground-deep) 44%, transparent)" };
const PRICE_BADGE = { color: "var(--sky)", borderColor: "color-mix(in srgb, var(--sky) 36%, transparent)", background: "color-mix(in srgb, var(--blue) 18%, transparent)" };
const ACTIVE_PILL = { color: "var(--ink)", borderColor: "color-mix(in srgb, var(--sky) 50%, transparent)", background: "linear-gradient(180deg, color-mix(in srgb, var(--sky) 28%, transparent), color-mix(in srgb, var(--blue) 22%, transparent))" };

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
    <div className="space-y-8">
      {salesPaused && <div className="glass-card rp-card cp-card p-5"><PanelMessage>Purchases are paused right now. You can browse the catalog; nothing can be added to the cart.</PanelMessage></div>}
      {credits.length > 0 && (
        <section className="glass-card rp-card cp-card p-6 space-y-5" aria-label="Audit credits" style={ACTIVE_BORDER}>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-lg font-semibold text-foreground m-0">Audit credits</h3>
              <p className="text-sm text-foreground-secondary mt-1 mb-0">Spend an unspent credit to queue a full audit on any repository URL.</p>
            </div>
            <span className="cp-pill py-1! px-3! text-xs!" style={ACTIVE_PILL}>{credits.reduce((sum, c) => sum + c.count, 0)} available</span>
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 gap-4 list-none m-0 p-0">
            {credits.map((c) => (
              <li key={c.sku} data-credit={c.sku} className="rounded-2xl border border-border p-4 flex flex-col gap-3 min-w-0" style={INSET_SURFACE}>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <b className="text-base font-semibold text-foreground">{c.name}</b>
                  <span className="font-mono text-xs px-2.5 py-1 rounded-full border shrink-0" style={PRICE_BADGE}>{c.count} unspent</span>
                </div>
                <label className="block space-y-1.5 text-sm font-medium text-foreground">
                  <span>Repository URL</span>
                  <input type="url" className="rp-field min-h-[44px]!" value={targets[c.sku] || ""} onChange={(e) => setTargets({ ...targets, [c.sku]: e.target.value })} placeholder="https://github.com/owner/repo" />
                </label>
                <button type="button" className="btn-primary rp-btn min-h-[44px]! w-full sm:w-auto self-start px-5!" disabled={busy || !(targets[c.sku] || "").trim()} onClick={() => runAudit(c.sku)}>Run this audit</button>
              </li>
            ))}
          </ul>
          {ran && <PanelMessage>Audit queued. One credit spent.</PanelMessage>}
        </section>
      )}
      {groups.map((g) => (
        <section key={g.id} className="space-y-4" aria-label={g.title}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h3 className="text-lg font-semibold text-foreground m-0">{g.title}</h3>
            <span className="font-mono text-xs text-foreground-secondary">{g.items.length === 1 ? "1 option" : `${g.items.length} options`}</span>
          </div>
          <ul className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 list-none m-0 p-0">
            {g.items.map((i) => {
              const inCart = cart.includes(i.id);
              return (
                <li key={i.id} data-sku={i.id} data-state={i.state} className="glass-card rp-card cp-card p-5 flex flex-col gap-4 min-w-0" style={i.owned || inCart ? ACTIVE_BORDER : undefined}>
                  <div className="flex flex-wrap items-start justify-between gap-2.5">
                    <div className="min-w-0 space-y-1.5">
                      <b className="block text-base font-semibold text-foreground leading-snug">{i.name}</b>
                      {inCart && !i.owned && <span className="inline-flex items-center rounded-full border px-2.5 py-0.5 text-xs font-medium" style={ACTIVE_PILL}>In cart</span>}
                    </div>
                    <span className="font-mono text-xs font-semibold px-3 py-1 rounded-full border shrink-0 whitespace-nowrap" style={PRICE_BADGE}>{i.priceLine}</span>
                  </div>
                  <ul className="space-y-2 list-none m-0 p-0 text-sm text-foreground-secondary flex-1">
                    {i.includes.map((feat) => (
                      <li key={feat} className="flex items-start gap-2.5 leading-snug">
                        <span className="h-1.5 w-1.5 rounded-full shrink-0 mt-2" style={{ background: "var(--sky)" }} aria-hidden="true" />
                        <span className="min-w-0 break-words">{feat}</span>
                      </li>
                    ))}
                  </ul>
                  <div className="mt-auto pt-4 border-t border-border">
                    {i.owned ? (
                      <span className="inline-flex items-center justify-center w-full min-h-[44px] rounded-full border px-4 text-sm font-medium" style={ACTIVE_PILL}>Active on your account</span>
                    ) : i.state === "cart" ? (
                      <button type="button" className={`${inCart ? "btn-secondary" : "btn-primary"} rp-btn min-h-[44px]! w-full`} disabled={salesPaused || busy} aria-pressed={inCart} onClick={() => toggle(i.id)}>{inCart ? "Remove" : "Add to cart"}</button>
                    ) : i.state === "contact" ? (
                      <a className="btn-secondary rp-btn min-h-[44px]! w-full" href={`mailto:${supportEmail}?subject=${encodeURIComponent(i.name)}`}>Contact sales</a>
                    ) : i.state === "waitlist" ? (
                      <span className="inline-flex items-center justify-center w-full min-h-[44px] rounded-full border border-border px-4 text-sm font-medium text-foreground-secondary">Waitlist</span>
                    ) : (
                      <a className="btn-secondary rp-btn min-h-[44px]! w-full" href="/pricing">Subscribe on the pricing page</a>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
      <section className="glass-card rp-card cp-card p-6 space-y-5" aria-label="Cart" style={picked.length > 0 ? ACTIVE_BORDER : undefined}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-lg font-semibold text-foreground m-0">Cart</h3>
            <span className="cp-pill py-0.5! px-3! text-xs!" style={picked.length > 0 ? ACTIVE_PILL : undefined}>{picked.length === 1 ? "1 item" : `${picked.length} items`}</span>
          </div>
          {hasSubscription && picked.some((i) => i.interval) && <span className="text-xs text-foreground-secondary">Recurring add-ons are prorated onto your active subscription.</span>}
        </div>
        {picked.length === 0 ? (
          <p className="text-sm text-foreground-secondary m-0">Nothing in the cart yet.</p>
        ) : (
          <ul className="divide-y divide-border list-none m-0 p-0 rounded-2xl border border-border overflow-hidden" style={INSET_SURFACE}>
            {picked.map((i) => (
              <li key={i.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3.5">
                <b className="text-sm font-semibold text-foreground min-w-0">{i.name}</b>
                <div className="flex items-center gap-3">
                  <span className="font-mono text-sm text-accent-light">{i.priceLine}</span>
                  <button type="button" className="cp-link text-xs! min-h-[44px] px-2!" disabled={busy} aria-label={`Remove ${i.name} from cart`} onClick={() => toggle(i.id)}>Remove</button>
                </div>
              </li>
            ))}
          </ul>
        )}
        {error && <PanelMessage role="alert" tone="found">{error}</PanelMessage>}
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 pt-1">
          <p className="text-xs text-foreground-secondary m-0">Prices are verified live by the server at checkout.</p>
          <button type="button" className="btn-primary rp-btn min-h-[44px]! w-full sm:w-auto px-6!" disabled={salesPaused || busy || picked.length === 0} onClick={checkout}>
            {busy ? "Working" : hasSubscription ? "Add to subscription and check out" : "Check out"}
          </button>
        </div>
      </section>
    </div>
  );
}
