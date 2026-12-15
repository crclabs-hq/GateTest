import "../home.css";
import "../home-lower.css";
import "../home-flagship.css";
import "./product.css";
import Link from "next/link";
import type { Metadata } from "next";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, canonicalUrl, contentMetadata, faqSchema, jsonLd } from "@/app/lib/seo/schema";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { tierPrice } from "@/app/lib/format-price";
import { BuyLink } from "@/app/components/BuyLink";
import { FREE_SCAN_HREF, FREE_SCAN_LABEL, PaidOnly, SalesLine } from "@/app/components/ScanCta";
import { productBySlug, type ProductDef } from "./product-data";
import { ProductSample } from "./ProductSamples";
import { SceneBackdrop } from "@/app/components/visual/SceneBackdrop";
import { Atmosphere } from "@/app/components/visual/Atmosphere";
import { HardwareLoop } from "@/app/components/visual/HardwareLoop";
import type { SceneKey } from "@/app/components/visual/scenes";


/**
 * One template for the five tier pages. The first viewport sells the
 * product: what it is, what you get, a real picture. Detail follows.
 * The free scan is always the primary action. The price line and the buy
 * link are the on-sale state: they sit behind PaidOnly (the sales switch,
 * through components/BuyLink.tsx), so a paused page shows the free scan and
 * the closed line from SalesLine and nothing else.
 */

export function productMetadata(slug: string): Metadata {
  const p = productBySlug(slug);
  return contentMetadata({ title: p.metaTitle, description: p.metaDescription, path: `/product/${p.slug}` });
}

function Schema({ p }: { p: ProductDef }) {
  const product = {
    "@context": "https://schema.org",
    "@type": "Product",
    name: `GateTest ${p.name}`,
    description: p.metaDescription,
    brand: { "@type": "Brand", name: "GateTest" },
    url: canonicalUrl(`/product/${p.slug}`),
    offers: offersWhenOpen({ "@type": "Offer", priceCurrency: "USD", price: schemaPrice(p.tier) }),
  };
  const crumbs = [{ name: "GateTest", path: "/" }, { name: "Product", path: "/product" }, { name: p.name }];
  return (
    <>
      {[breadcrumbSchema(crumbs), product, faqSchema(p.faq)].map((o, i) => (
        <NonceScript key={i} type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(o) }} /* gluecron:allow-static-scan — ld+json built from constant product data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      ))}
    </>
  );
}

const SCENE_BY_PRODUCT: Record<string, SceneKey> = {
  "quick-scan": "start",
  "full-scan": "product",
  "scan-and-fix": "resources",
  forensic: "security",
  continuous: "platform",
};

const VIDEO_BY_PRODUCT: Partial<Record<string, { src: string; poster: string; caption: string; badge: string }>> = {
  "scan-and-fix": {
    src: "/hero/microvm-chamber-loop.mp4",
    poster: "/hero/microvm-chamber-poster.jpg",
    caption: "Isolated remediation & regression verification",
    badge: "Scan + Fix",
  },
  forensic: {
    src: "/hero/ed25519-seal-loop.mp4",
    poster: "/hero/ed25519-seal-poster.jpg",
    caption: "Signed forensic & boardroom evidence pack",
    badge: "Forensic",
  },
  continuous: {
    src: "/hero/gate-arch-loop.mp4",
    poster: "/images/home/hero-1800.webp",
    caption: "Continuous org-flat pull request verification",
    badge: "Org-Flat",
  },
};

function Hero({ p }: { p: ProductDef }) {
  const film = VIDEO_BY_PRODUCT[p.slug];
  return (
    <section className="pt-hero" aria-labelledby="pt-h1">
      <SceneBackdrop scene={SCENE_BY_PRODUCT[p.slug] ?? "product"} priority side="wash" />
      <div className="hm-in pt-hero-in">
        <div className="pt-hero-copy">
          <nav aria-label="Breadcrumb" className="pt-crumb">
            <Link href="/product">Product</Link>
            <span aria-hidden="true">/</span>
            <span aria-current="page">{p.name}</span>
          </nav>
          <h1 id="pt-h1">{p.h1}</h1>
          <p className="pt-lede">{p.lede}</p>
          <div className="pt-actions">
            <Link className="btn-cta hm-btn" href={FREE_SCAN_HREF}>{FREE_SCAN_LABEL}</Link>
            <BuyLink tier={p.tier} className="btn-secondary hm-btn" label={`Buy ${p.name}`} />
            <a className="btn-secondary hm-btn" href="#pt-sample">See what you get</a>
          </div>
          <PaidOnly closed={<SalesLine className="pt-sales" />}>
            <p className="pt-price">{p.name}: <b>{tierPrice(p.tier)}</b></p>
          </PaidOnly>
        </div>
        <div className="pt-hero-art">
          {film ? (
            <HardwareLoop
              src={film.src}
              poster={film.poster}
              caption={film.caption}
              badge={film.badge}
              priority
              hideBar
            />
          ) : (
            <div className="pt-bezel">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={p.art.src} srcSet={p.art.srcSet} sizes="(min-width: 900px) 52vw, 100vw" width={p.art.w} height={p.art.h} alt="" fetchPriority="high" decoding="async" />
            </div>
          )}
          <dl className="pt-facts hm-plate">
            {p.facts.map(([fig, label]) => (
              <div key={label}><dt>{label}</dt><dd>{fig}</dd></div>
            ))}
          </dl>
        </div>
      </div>
    </section>
  );
}

function Included({ p }: { p: ProductDef }) {
  return (
    <section className="atm-host hm-section" aria-labelledby="pt-inc-h">
      <Atmosphere variant="grid" />
      <div className="hm-in pt-two">
        <h2 id="pt-inc-h" className="hm-h2">{p.includedHeading}</h2>
        <ul className="pt-rows hm-plate">
          {p.included.map((it) => (
            <li key={it.h}>
              <i className="hm-orb" aria-hidden="true" />
              <span><b>{it.h}</b><small>{it.p}</small></span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function Runs({ p }: { p: ProductDef }) {
  return (
    <section className="atm-host hm-section" aria-labelledby="pt-run-h">
      <Atmosphere variant="contour" />
      <div className="hm-in">
        <h2 id="pt-run-h" className="hm-h2">{p.runsHeading}</h2>
        <ol className="pt-steps">
          {p.steps.map((s, i) => (
            <li key={s.h} className="hm-plate">
              <span className="pt-step-n" aria-hidden="true">{i + 1}</span>
              <h3>{s.h}</h3>
              <p>{s.p}{s.link ? <> <Link href={s.link.href}>{s.link.label}</Link></> : null}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}

function NotIncluded({ p }: { p: ProductDef }) {
  return (
    <section className="atm-host hm-section" aria-labelledby="pt-not-h">
      <Atmosphere variant="glow" />
      <div className="hm-in pt-two">
        <div>
          <h2 id="pt-not-h" className="hm-h2">What it does not do.</h2>
          <p className="hm-lede">The limits, stated before you rely on them.</p>
        </div>
        <ul className="pt-rows hm-plate">
          {p.notIncluded.map((it) => (
            <li key={it.h}>
              <i className="hm-ring" aria-hidden="true" />
              <span><b>{it.h}</b><small>{it.p}</small></span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function FaqBand({ p }: { p: ProductDef }) {
  return (
    <section className="atm-host hm-section" aria-labelledby="pt-faq-h">
      <Atmosphere variant="grid" />
      <div className="hm-in">
        <h2 id="pt-faq-h" className="hm-h2">Questions.</h2>
        <dl className="pt-faq hm-plate">
          {p.faq.map((f) => (
            <div key={f.q}><dt>{f.q}</dt><dd>{f.a}</dd></div>
          ))}
        </dl>
      </div>
    </section>
  );
}

function Closer({ p }: { p: ProductDef }) {
  return (
    <section className="atm-host hm-section pt-close" aria-labelledby="pt-close-h">
      <Atmosphere variant="contour" />
      <div className="hm-in">
        <h2 id="pt-close-h" className="hm-h2">See it on your code.</h2>
        <p className="hm-lede">The free scan reads a repository and returns a real result, with no card.</p>
        <div className="pt-actions">
          <Link className="btn-cta hm-btn" href={FREE_SCAN_HREF}>{FREE_SCAN_LABEL}</Link>
          <BuyLink tier={p.tier} className="btn-secondary hm-btn" label={`Buy ${p.name}`} />
          <Link className="btn-secondary hm-btn" href={`/product/${p.next.slug}`}>Next: {p.next.label}</Link>
        </div>
        <p className="hm-note">{p.next.why} <Link href="/product">Compare every tier</Link></p>
      </div>
    </section>
  );
}

export function ProductPage({ slug }: { slug: string }) {
  const p = productBySlug(slug);
  return (
    <main className="hm pt">
      <Schema p={p} />
      <Hero p={p} />
      <Included p={p} />
      <section id="pt-sample" className="atm-host hm-section pt-sample-band" aria-labelledby="pt-sample-h">
      <Atmosphere variant="glow" />
        <div className="hm-in"><ProductSample sample={p.sample} /></div>
      </section>
      <Runs p={p} />
      <NotIncluded p={p} />
      <FaqBand p={p} />
      <Closer p={p} />
    </main>
  );
}
