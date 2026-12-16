import type { ReactNode } from "react";
import Link from "next/link";
import "./marketing.css";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, faqSchema, jsonLd } from "@/app/lib/seo/schema";
import { FREE_SCAN_HREF, FREE_SCAN_LABEL } from "@/app/components/ScanCta";
import { BuyLink, PriceNote } from "@/app/components/BuyLink";
import { CHECKS, CORPUS_SIZE, QUICK_CHECKS } from "../home/home-data";
import { ReportVisual } from "./visuals";
import { Atmosphere, type AtmosphereVariant } from "../visual/Atmosphere";
import { SceneBackdrop } from "../visual/SceneBackdrop";
import type { SceneKey } from "../visual/scenes";

/**
 * The one page template for the product and solution family (Sweep A,
 * 2026-11-24): breadcrumb, hero with a real product visual, proof bar,
 * ruled feature plate, the page's own body, FAQ and a closing call.
 * Every section is optional except the hero; a page that has nothing true
 * to say in a section leaves it out. Counts come from home-data (generated
 * files), never typed here.
 */
export interface Cta { label: string; href: string }
export interface Crumb { name: string; path?: string }
export interface Fig { value: ReactNode; label: ReactNode }
export interface Feature { title: string; body: ReactNode; href?: string; cta?: string }
export interface Qa { q: string; a: string }
/** A paid offer for the on-sale state: tier key from lib/checkout-tiers.ts (or "no-slop-gate") and the words on the button. Shown only while sales are open. */
export interface Buy { tier: string; label: string }

export interface MarketingPageProps {
  breadcrumbs: Crumb[];
  hero: {
    /** The small status line above the headline (a category, or "Coming"). Sentence case. */
    badge?: string;
    title: ReactNode;
    /** What it is, in one line. */
    lede: ReactNode;
    /** Who it is for. */
    audience: ReactNode;
    primary?: Cta;
    primaryNode?: ReactNode;
    secondary?: Cta;
    /** The paid offer beside the free scan (on-sale state only). */
    buy?: Buy;
    /** A real product visual. Defaults to the real NodeGoat report. */
    visual?: ReactNode;
    /** The photographic scene behind the hero (mood imagery only; the product visual stays real). Without one the hero gets the atmosphere layer. */
    scene?: SceneKey;
  };
  /** Figures on one plate. Defaults to the generated platform counts. */
  proof?: { figures: Fig[]; source?: ReactNode } | false;
  features?: { title: string; lede?: ReactNode; items: Feature[]; cols?: 2 | 3 };
  /** The page's own sections, placed after the feature plate. */
  children?: ReactNode;
  faq?: Qa[];
  /**
   * The closing band. Its paid offer defaults to the Full Scan with a gated
   * "Pay per scan" line; pass `buy` to name another product, or `buy: false`
   * for a page whose product is not sold (an item that is only coming).
   */
  closing?: { scene?: SceneKey | false; title: string; body?: ReactNode; primary?: Cta; primaryNode?: ReactNode; secondary?: Cta; buy?: Buy | false; priceTier?: string };
}

/** The one-time scan tiers: their closing line says "pay per scan". Anything else (a plan, a report unlock) states its own price. */
const SCAN_TIERS = new Set(["quick", "full", "scan_fix", "nuclear"]);

export function defaultProofFigures(): Fig[] {
  return [
    { value: CHECKS, label: "modules in one gate" },
    { value: QUICK_CHECKS, label: "run in the quick suite" },
    { value: CORPUS_SIZE, label: "third-party repositories in the precision corpus" },
    { value: "3", label: "answers on every report: passed, found, not checked" },
  ];
}

function Actions({ primary, primaryNode, secondary, buy }: { primary?: Cta; primaryNode?: ReactNode; secondary?: Cta; buy?: Buy | false }) {
  const p = primary ?? { label: FREE_SCAN_LABEL, href: FREE_SCAN_HREF };
  return (
    <div className="mk-acts">
      {primaryNode ?? <Link href={p.href} className="btn-cta">{p.label}</Link>}
      {buy && <BuyLink tier={buy.tier} label={buy.label} className="btn-secondary" />}
      {secondary && <Link href={secondary.href} className="btn-secondary">{secondary.label}</Link>}
    </div>
  );
}

/** A heading block for a section a page adds itself; pair with <Block>. */
export function Block({ id, title, lede, children, atmosphere = "glow" }: { id?: string; title: ReactNode; lede?: ReactNode; children?: ReactNode; atmosphere?: AtmosphereVariant | false }) {
  return (
    <section id={id} className="mk-sec atm-host" style={{ scrollMarginTop: 96 }}>
      {atmosphere && <Atmosphere variant={atmosphere} />}
      <div className="mk-in">
        <h2 className="mk-sec-h">{title}</h2>
        {lede && <p className="mk-sec-p">{lede}</p>}
        {children && <div className="mk-sec-body">{children}</div>}
      </div>
    </section>
  );
}

export function MarketingPage({ breadcrumbs, hero, proof, features, children, faq, closing }: MarketingPageProps) {
  const figures = proof === false ? null : (proof?.figures ?? defaultProofFigures());
  const proofSource = proof === false ? null : proof?.source;
  return (
    <main className="mk">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema(breadcrumbs)) }} /* gluecron:allow-static-scan — ld+json from the page's constant breadcrumb and FAQ data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      {faq && faq.length > 0 && (
        <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(faqSchema(faq)) }} /* gluecron:allow-static-scan — ld+json from the page's constant breadcrumb and FAQ data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      )}

      <header className="mk-hero">
        {hero.scene ? <SceneBackdrop scene={hero.scene} priority side="wash" /> : <Atmosphere variant="contour" />}
        <div className="mk-in">
          <nav className="mk-crumbs" aria-label="Breadcrumb">
            <ol>
              {breadcrumbs.map((c, i) => (
                <li key={c.name}>
                  {c.path && i < breadcrumbs.length - 1 ? <Link href={c.path}>{c.name}</Link> : <span aria-current={i === breadcrumbs.length - 1 ? "page" : undefined}>{c.name}</span>}
                </li>
              ))}
            </ol>
          </nav>
          <div className="mk-hero-grid has-[[data-scan-results]]:!grid-cols-1 has-[[data-scan-results]]:!items-start">
            <div className="[.mk-hero-grid:has([data-scan-results])_&]:hidden">
              {hero.badge && <p className="mk-badge">{hero.badge}</p>}
              <h1 className="mk-h1">{hero.title}</h1>
              <p className="mk-lede">{hero.lede}</p>
              <p className="mk-who"><b>Built for</b> {hero.audience}</p>
              <Actions primary={hero.primary} primaryNode={hero.primaryNode} secondary={hero.secondary} buy={hero.buy} />
            </div>
            {hero.visual ?? <ReportVisual />}
          </div>
        </div>
      </header>

      {figures && (
        <section className="mk-proof atm-host" aria-label="By the numbers">
          <Atmosphere variant="glow" />
          <div className="mk-in">
            <div className="mk-glass mk-proof-plate">
              {figures.map((f, i) => (
                <div key={i}>
                  <span className="mk-fig">{f.value}</span>
                  <span className="mk-fig-l">{f.label}</span>
                </div>
              ))}
            </div>
            {proofSource && <p className="mk-proof-src">{proofSource}</p>}
          </div>
        </section>
      )}

      {features && (
        <Block title={features.title} lede={features.lede} atmosphere="grid">
          <div className="mk-glass mk-feat" data-cols={features.cols === 2 ? "2" : "3"}>
            {features.items.map((f) => (
              <div key={f.title}>
                <h3>{f.title}</h3>
                <p>{f.body}</p>
                {f.href && <Link href={f.href} className="mk-more">{f.cta ?? "Read more"}</Link>}
              </div>
            ))}
          </div>
        </Block>
      )}

      {children}

      {faq && faq.length > 0 && (
        <Block title="Questions people ask first">
          <div className="mk-glass mk-faq">
            {faq.map((x) => (
              <details key={x.q}>
                <summary>{x.q}</summary>
                <p>{x.a}</p>
              </details>
            ))}
          </div>
        </Block>
      )}

      <section className="mk-close" aria-label="Get started">
        {closing?.scene === false ? <Atmosphere variant="streaks" /> : <SceneBackdrop scene={closing?.scene ?? "verify"} side="center" motion="still" />}
        <div className="mk-in">
          <h2 className="mk-sec-h">{closing?.title ?? "See what your repository says."}</h2>
          <p className="mk-sec-p">{closing?.body ?? "Paste a repository address and read the three-state report: what passed, what was found, and what could not be checked."}</p>
          {closing?.buy !== false && (
            <p className="mk-sec-p">
              {SCAN_TIERS.has(closing?.buy?.tier ?? "full") ? (
                <PriceNote tier={closing?.priceTier ?? "quick"} before="Pay per scan, not per seat. One-time scans never auto-renew. From " after="." />
              ) : (
                <PriceNote tier={closing?.buy?.tier ?? "full"} before="Price: " after="." />
              )}
            </p>
          )}
          <Actions
            primary={closing?.primary}
            primaryNode={closing?.primaryNode}
            secondary={closing?.secondary ?? { label: "How the scan works", href: "/how-it-works" }}
            buy={closing?.buy === false ? false : (closing?.buy ?? { tier: "full", label: "Buy a Full Scan" })}
          />
        </div>
      </section>
    </main>
  );
}
