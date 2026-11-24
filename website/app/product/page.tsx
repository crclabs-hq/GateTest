import "../home.css";
import "../home-lower.css";
import "./product.css";
import Link from "next/link";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, contentMetadata, jsonLd } from "@/app/lib/seo/schema";
import { tierPrice } from "@/app/lib/format-price";
import { FREE_SCAN_HREF, FREE_SCAN_LABEL, PaidOnly, SalesLine } from "@/app/components/ScanCta";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { PRODUCTS } from "./product-data";
import { SceneBackdrop } from "@/app/components/visual/SceneBackdrop";
import { Atmosphere } from "@/app/components/visual/Atmosphere";

export const metadata = contentMetadata({
  title: "GateTest products: five ways to check a repository",
  description: `Quick Scan, Full Scan, Scan + Fix, Forensic Scan and Continuous. Pick how deep to look, from a fast read to a board-ready report to every push in your organisation. ${TOTAL_MODULES} modules in one engine.`,
  path: "/product",
});

const BLURB: Record<string, string> = {
  "quick-scan": "A fast read: syntax, lint, secrets and code quality.",
  "full-scan": "Every check that applies to a repository, one verdict.",
  "scan-and-fix": "The full scan, then a tested pull request of fixes.",
  forensic: "Diagnosis, attack chains and a board-ready report.",
  continuous: "Every push in every repository of your organisation.",
};

export default function ProductIndex() {
  return (
    <main className="hm pt">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Product" }])) }} /* gluecron:allow-static-scan — ld+json built from constant product data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */
      />
      <section className="pt-index-head" aria-labelledby="pt-h1">
        <SceneBackdrop scene="product" priority side="start" />
        <div className="hm-in">
          <h1 id="pt-h1">Choose how deep to look.</h1>
          <p className="pt-lede">
            One engine, {TOTAL_MODULES} modules, five ways to use it. Every tier gives a located finding and a plain list of
            what it could not check.
          </p>
          <div className="pt-actions">
            <Link className="btn-cta hm-btn" href={FREE_SCAN_HREF}>{FREE_SCAN_LABEL}</Link>
            <PaidOnly><Link className="btn-secondary hm-btn" href="/pricing">Compare plans and prices</Link></PaidOnly>
          </div>
          <PaidOnly closed={<SalesLine className="pt-sales" />}>
            <p className="pt-price">Prices are on the <Link href="/pricing">pricing page</Link>.</p>
          </PaidOnly>
        </div>
      </section>
      <section className="atm-host hm-section" aria-label="Products">
      <Atmosphere variant="grid" />
        <div className="hm-in">
          <ul className="pt-index">
            {PRODUCTS.map((p) => (
              <li key={p.slug} className="hm-plate">
                <Link href={`/product/${p.slug}`} className="pt-card">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={p.art.src} srcSet={p.art.srcSet} sizes="(min-width: 900px) 33vw, 100vw" width={p.art.w} height={p.art.h} alt="" loading="lazy" decoding="async" />
                  <div className="pt-card-t">
                    <h2>{p.name}</h2>
                    <span>{BLURB[p.slug]}</span>
                    <PaidOnly><span className="pt-price">{tierPrice(p.tier)}</span></PaidOnly>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </main>
  );
}
