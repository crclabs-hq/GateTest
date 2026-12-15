import Link from "next/link";
import packCatalog from "@/app/data/pack-catalog.json";
import { PaidOnly } from "@/app/components/ScanCta";
import {
  ORG_PLANS, APPLIANCE, PACK_SUITES, MA_PACKS, PACK_SUITE_OF, priceLine, usd,
  type Sku,
} from "../../lib/product-catalog.ts";
import { SUPPORT_EMAIL } from "../../lib/site-url";

/** Org ladder, appliance, pack suites and M&A packs from lib/product-catalog.ts (GT-C.3/C.6). */
const BTN = "inline-flex items-center justify-center min-h-10 px-4 rounded-lg border border-[var(--v2-border,var(--border))] text-sm font-semibold hover:border-accent hover:text-accent transition-colors";

const mail = (subject: string): string => `mailto:${SUPPORT_EMAIL}?subject=${encodeURIComponent(subject)}`;

function Cta({ s }: { s: Sku }) {
  if (s.sale === "checkout" && s.checkoutTier) {
    const paused = <a className={BTN} href={mail(`GateTest ${s.name}`)} data-paused-cta={s.id}>Notify me</a>;
    return (
      <PaidOnly closed={paused}>
        <Link className={BTN} href={`/checkout?tier=${encodeURIComponent(s.checkoutTier)}`} data-checkout={s.id}>Subscribe</Link>
      </PaidOnly>
    );
  }
  const contact = s.sale === "contact";
  return <a className={BTN} href={mail(`GateTest ${s.name}${contact ? "" : " waitlist"}`)} data-waitlist={contact ? undefined : s.id}>{contact ? "Talk to us" : "Join the list"}</a>;
}

const packName = new Map(packCatalog.packs.map((p) => [p.id, p.name]));

export function OrgLadder() {
  return (
    <div data-org-ladder>
      <h2 className="v2-h2 mb-2">Per organisation, flat</h2>
      <p className="text-sm text-[var(--v2-muted)] mb-6 max-w-3xl">One price for the whole organisation, capped by active committers. No per-seat charge. Prices in USD, excluding tax.</p>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {ORG_PLANS.map((p) => (
          <article key={p.id} className="v2-card flex flex-col" data-plan={p.id}>
            <h3 className="font-semibold text-lg">{p.name}</h3>
            <p className="v2-mono text-3xl mt-2 mb-1">{priceLine(p)}</p>
            <p className="text-xs text-[var(--v2-muted)] mb-4">up to {p.committerCap} active committers{p.id === "enterprise" ? ", then quoted by size, under an MSA" : ""}</p>
            <ul className="text-sm space-y-1.5 mb-5 flex-grow list-disc pl-5">
              {p.includesPlan ? <li><b>Everything in {p.includesPlan}</b>, plus:</li> : null}
              {p.includes.map((x) => <li key={x}>{x}</li>)}
            </ul>
            <Cta s={p} />
          </article>
        ))}
      </div>
      <p className="mt-4 text-xs text-[var(--v2-muted)]">Annual prepay (two months free) is coming; it is not offered at checkout yet.</p>
      <div className="v2-card mt-6 flex flex-col sm:flex-row sm:items-center gap-4" data-plan={APPLIANCE.id}>
        <div className="flex-1">
          <h3 className="font-semibold text-lg">{APPLIANCE.name} <span className="v2-mono text-base text-[var(--v2-muted)]">{priceLine(APPLIANCE)}</span></h3>
          <p className="text-sm text-[var(--v2-muted)] mt-1">GateTest running entirely on your own infrastructure with zero egress and signed merge attestations. Quoted per deployment; there is no checkout.</p></div>
        <Cta s={APPLIANCE} />
      </div>
    </div>
  );
}

export function PackSuites() {
  return (
    <div data-pack-suites>
      <h2 className="v2-h2 mb-2">Audit packs, by suite</h2>
      <p className="text-sm text-[var(--v2-muted)] mb-6 max-w-3xl">
        Each suite is one monthly price for every pack in it. Packs run offline inside your own infrastructure.{" "}
        <Link href="/packs" className="text-accent hover:underline">See each pack and what it found on public code</Link>.
      </p>
      <div className="grid gap-4 md:grid-cols-3">
        {PACK_SUITES.map((s) => {
          const ids = Object.keys(PACK_SUITE_OF).filter((id) => PACK_SUITE_OF[id] === s.suite);
          return (
            <article key={s.id} className="v2-card flex flex-col" data-suite={s.id}>
              <h3 className="font-semibold text-lg">{s.name}</h3>
              <p className="v2-mono text-3xl mt-2 mb-4">{priceLine(s)}</p>
              <ul className="text-sm space-y-1.5 mb-5 flex-grow list-disc pl-5">{ids.map((id) => <li key={id}>{packName.get(id) ?? id}</li>)}</ul>
              <Cta s={s} />
            </article>
          );
        })}
      </div>
      <h3 className="font-semibold text-lg mt-10 mb-1">M&amp;A packs</h3>
      <p className="text-sm text-[var(--v2-muted)] mb-4">Per engagement, not monthly. Quoted: tell us the deal and we confirm scope.</p>
      <div className="grid gap-4 md:grid-cols-3" data-ma-packs>
        {MA_PACKS.map((m) => (
          <article key={m.id} className="v2-card flex flex-col" data-ma={m.id}>
            <h4 className="font-semibold">{m.name}</h4>
            <p className="v2-mono text-2xl mt-2 mb-4 flex-grow">{usd(m.priceCents)}</p>
            <Cta s={m} />
          </article>
        ))}
      </div>
    </div>
  );
}
