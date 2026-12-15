import "../home.css";
import "../home-lower.css";
import "../home-flagship.css";
import "./product.css";
import Link from "next/link";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, contentMetadata, jsonLd } from "@/app/lib/seo/schema";
import { tierPrice } from "@/app/lib/format-price";
import { FREE_SCAN_HREF, FREE_SCAN_LABEL, PaidOnly, SalesLine } from "@/app/components/ScanCta";
import { readSalesState } from "@/app/lib/sales-state";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { TOOL_COUNT } from "@/app/mcp/tools-data";
import { CLI_QUICK_COMMAND } from "@/app/lib/distribution";
import {
  ADDONS,
  ALL_SKUS,
  APPLIANCE,
  MA_PACKS,
  ORG_PLANS,
  PACK_SUITE_OF,
  PACK_SUITES,
  maPack,
  priceLine,
  suiteOfPack,
} from "@/app/lib/product-catalog";
import packCatalog from "@/app/data/pack-catalog.json";
import { HardwareLoop } from "@/app/components/visual/HardwareLoop";
import { PRODUCTS } from "./product-data";
import { ProductCatalogExplorer, type CatalogPackItem } from "./ProductCatalogExplorer";
import { SceneBackdrop } from "@/app/components/visual/SceneBackdrop";
import { Atmosphere } from "@/app/components/visual/Atmosphere";

export const metadata = contentMetadata({
  title: "GateTest Platform & Products — Full Enterprise Verification Suite",
  description: `Every GateTest product in one catalog: ${TOTAL_MODULES} engine checks, on-demand and continuous scans, ${packCatalog.packs.length} zero-egress audit packs, M&A due diligence, ${TOOL_COUNT} MCP agent tools, No-Slop gate, signed compliance reports, and the Sovereign Appliance.`,
  path: "/product",
});

const BLURB: Record<string, string> = {
  "quick-scan": "Fast baseline read: syntax, dependencies, exposed secrets and code quality.",
  "full-scan": "Every applicable deterministic check across security, auth, CI, AI safety and structure.",
  "scan-and-fix": "Full scan plus verified remediation pull requests, pair review and architecture report.",
  forensic: "Per-finding diagnosis, cross-file attack chains, CISO report and executive summary.",
  continuous: "Automated verification on every push and pull request across your entire organisation.",
};

const PLATFORM_SURFACES: { slug: string; badge: string; title: string; body: string; href: string; cta: string; meta: string }[] = [
  { slug: "signed-reports", badge: "Cryptographic Evidence", title: "Signed Compliance Reports", body: "Sign every JSON report with a key you control, file findings under OWASP Top 10 & CIS Controls v8, and verify integrity offline with verify-report.", href: "/product/signed-reports", cta: "Explore Signed Reports", meta: "gatetest verify-report" },
  { slug: "no-slop", badge: "AI Code Defense", title: "No-Slop & Fake-Fix Gate", body: "Reads diffs before merge and flags empty catches, skipped tests, weakened assertions, placeholder stubs and AI filler without needing an API key.", href: "/no-slop", cta: "See No-Slop Gate", meta: "Deterministic diff gate" },
  { slug: "mcp", badge: `${TOOL_COUNT} Agent Tools`, title: "Local & Hosted MCP Server", body: `Embed ${TOOL_COUNT} deterministic verification tools directly inside AI coding editors over local stdio (--offline) or hosted MCP endpoint.`, href: "/mcp", cta: "Explore MCP Server", meta: "Local free · Hosted org tier" },
  { slug: "wp", badge: "WordPress Fleet", title: "WordPress Health & Plugin Security", body: "Live-URL WordPress health audits, wp-config hardening checks, plugin CVE checks, and pre-deploy / WordPress.org release certification packs.", href: "/wp", cta: "Explore WordPress", meta: "Live probe + PHP AST packs" },
  { slug: "web", badge: "Live URL Posture", title: "Live Website Security & Quality Audit", body: "Inspect production HTTP headers, CSP/HSTS/CORS posture, TLS configuration, exposed artifacts, performance and accessibility on any live URL.", href: "/web", cta: "Run Live-Site Audit", meta: "One-time or recurring" },
  { slug: "cli", badge: "Zero-Egress Engine", title: "Offline CLI & CI/CD Gate", body: "Run the entire deterministic verification engine on your machine or locked-down CI runners with --offline, --diff, SARIF, JUnit and JSON output.", href: "/developers", cta: "Read CLI Docs", meta: CLI_QUICK_COMMAND },
];

function buildPackItems(includePrices: boolean): CatalogPackItem[] {
  return packCatalog.packs.map((p) => {
    const suiteKey = PACK_SUITE_OF[p.id] ?? "sovereign-compliance";
    const suite = suiteOfPack(p.id);
    const ma = maPack(p.id);
    const priceText = includePrices
      ? (suite ? `${priceLine(suite)} (suite)` : ma ? `${priceLine(ma)} / engagement` : "Quoted")
      : undefined;
    return {
      id: p.id,
      name: p.name,
      category: p.category,
      situation: p.situation,
      description: p.description,
      ruleCount: p.ruleCount,
      inputs: p.inputs,
      reports: p.reports,
      suiteKey,
      suiteName: suite ? `${suite.name} Suite` : "M&A Engagement",
      ...(priceText ? { priceText } : {}),
    };
  });
}

export default function ProductIndex() {
  const salesState = readSalesState();
  const packItems = buildPackItems(salesState === "open");
  return (
    <main className="hm pt">
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Product" }])) }} /* gluecron:allow-static-scan — ld+json built from constant product data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */
      />

      <section className="pt-index-head" aria-labelledby="pt-h1">
        <SceneBackdrop scene="product" priority side="start" />
        <div className="hm-in">
          <span className="hfl-eyebrow">Complete Enterprise Verification Platform</span>
          <h1 id="pt-h1">One engine. Every verification surface.</h1>
          <p className="pt-lede">
            {TOTAL_MODULES} deterministic modules powering on-demand audits, continuous org-wide gates, {packCatalog.packs.length} zero-egress
            audit packs, {TOOL_COUNT} MCP agent tools, M&amp;A technical due diligence, signed compliance evidence, and dedicated on-premise deployment.
          </p>
          <div className="pt-actions">
            <Link className="btn-cta hm-btn" href={FREE_SCAN_HREF}>{FREE_SCAN_LABEL}</Link>
            <Link className="btn-secondary hm-btn" href="/packs">Browse {packCatalog.packs.length} Audit Packs</Link>
            <PaidOnly><Link className="btn-secondary hm-btn" href="/pricing">Compare all plans &amp; pricing</Link></PaidOnly>
          </div>
          <PaidOnly closed={<SalesLine className="pt-sales" />}>
            <p className="pt-price">Full commercial pricing is published on the <Link href="/pricing">pricing page</Link>.</p>
          </PaidOnly>

          <dl className="hm-plate pt-summary-bar" aria-label="GateTest platform inventory">
            <div><dt>Deterministic modules</dt><dd>{TOTAL_MODULES}</dd></div>
            <div><dt>Zero-egress audit packs</dt><dd>{packCatalog.packs.length}</dd></div>
            <div><dt>MCP agent tools</dt><dd>{TOOL_COUNT}</dd></div>
            <div><dt>Commercial SKUs</dt><dd>{ALL_SKUS.length}</dd></div>
          </dl>
        </div>
      </section>

      <section id="scans" className="atm-host hm-section" aria-labelledby="pt-scans-h">
        <Atmosphere variant="grid" />
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Repository Scan &amp; Gate Tiers</span>
              <h2 id="pt-scans-h" className="hm-h2 hm-h2-wide">Choose your depth — from instant triage to forensic reports.</h2>
            </div>
            <p className="hm-lede">Every tier names the exact file and line for every finding and explicitly lists anything it could not check.</p>
          </div>
          <ul className="pt-index">
            {PRODUCTS.map((p) => (
              <li key={p.slug} className="hm-plate">
                <Link href={`/product/${p.slug}`} className="pt-card">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={p.art.src} srcSet={p.art.srcSet} sizes="(min-width: 900px) 33vw, 100vw" width={p.art.w} height={p.art.h} alt="" loading="lazy" decoding="async" />
                  <div className="pt-card-t">
                    <h3>{p.name}</h3>
                    <span>{BLURB[p.slug]}</span>
                    <PaidOnly><span className="pt-price">{tierPrice(p.tier)}</span></PaidOnly>
                  </div>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section id="surfaces" className="hm-section" aria-labelledby="pt-surf-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Platform Capabilities &amp; Add-Ons</span>
              <h2 id="pt-surf-h" className="hm-h2 hm-h2-wide">Editor MCP, Fake-Fix defense, WordPress, Live Web &amp; Signed Evidence.</h2>
            </div>
            <p className="hm-lede">Deploy the exact same verification engine inside developer IDEs, CI pipelines, WordPress agencies, and audit workflows.</p>
          </div>
          <ul className="pt-surface-grid">
            {PLATFORM_SURFACES.map((s) => (
              <li key={s.slug} className="hm-plate pt-surface-card">
                <span className="pt-badge">{s.badge}</span>
                <h3>{s.title}</h3>
                <p>{s.body}</p>
                <code className="pt-cmd">{s.meta}</code>
                <Link className="btn-secondary hm-btn min-h-11 pt-pack-cta" href={s.href}>{s.cta}</Link>
              </li>
            ))}
          </ul>
          <PaidOnly>
            <ul className="pt-addon-strip" aria-label="Standalone subscription add-ons">
              {ADDONS.map((a) => (
                <li key={a.id} className="hm-plate pt-addon-pill">
                  <strong>{a.name}</strong>
                  <span>{a.includes[0]}</span>
                  <b>{priceLine(a)}</b>
                </li>
              ))}
            </ul>
          </PaidOnly>
        </div>
      </section>

      <section id="audit-packs" className="hm-section hfl-showcase" aria-labelledby="pt-packs-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Specialized Offline Audit Packs</span>
              <h2 id="pt-packs-h" className="hm-h2 hm-h2-wide">{packCatalog.packs.length} zero-egress audit packs across {PACK_SUITES.length} suites &amp; M&amp;A.</h2>
            </div>
            <p className="hm-lede">Purpose-built compliance, cloud IaC, polyglot AppSec, AI risk, WordPress, and M&amp;A due diligence packs that run offline inside your infrastructure.</p>
          </div>
          <ProductCatalogExplorer packs={packItems} salesState={salesState} />
        </div>
      </section>

      <section id="org-plans" className="hm-section" aria-labelledby="pt-org-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Organisation &amp; Sovereign Licensing</span>
              <h2 id="pt-org-h" className="hm-h2 hm-h2-wide">Built to govern entire engineering orgs and air-gapped estates.</h2>
            </div>
            <p className="hm-lede">Org-flat plans cover every repository under your owner, or run the full Sovereign Appliance inside your own VPC or bare metal.</p>
          </div>

          <ul className="pt-org-grid">
            {ORG_PLANS.map((plan) => (
              <li key={plan.id} className="hm-plate pt-org-card">
                <div className="pt-pack-top">
                  <h3>{plan.name}</h3>
                  {plan.committerCap && <span className="pt-badge">Up to {plan.committerCap} committers</span>}
                </div>
                <PaidOnly><p className="pt-org-price">{priceLine(plan)}</p></PaidOnly>
                {plan.includesPlan && <p className="pt-org-sub">Everything in {plan.includesPlan}, plus:</p>}
                <ul className="pt-org-list">
                  {plan.includes.map((item) => <li key={item}>{item}</li>)}
                </ul>
                <Link className="btn-secondary hm-btn min-h-11 pt-pack-cta" href={plan.sale === "contact" ? "/enterprise" : "/pricing"}>
                  {plan.sale === "contact" ? "Talk to Enterprise" : "See plan details"}
                </Link>
              </li>
            ))}
          </ul>

          <div className="hm-plate pt-appliance">
            <div className="pt-appliance-copy">
              <span className="hfl-eyebrow">Dedicated On-Premise Infrastructure</span>
              <h3>{APPLIANCE.name}</h3>
              <p>Run the entire GateTest verification engine, all {packCatalog.packs.length} audit packs, and cryptographic merge attestations on your own hardware with zero outbound traffic.</p>
              <ul className="pt-org-list">
                {APPLIANCE.includes.map((item) => <li key={item}>{item}</li>)}
              </ul>
              <div className="pt-actions">
                <Link className="btn-cta hm-btn min-h-11" href="/enterprise">Explore Enterprise &amp; Appliance</Link>
                <PaidOnly><span className="pt-appliance-price">{priceLine(APPLIANCE)}</span></PaidOnly>
              </div>
            </div>
            <div className="pt-appliance-media">
              <HardwareLoop src="/hero/sovereign-appliance-loop.mp4" poster="/hero/sovereign-appliance-poster.jpg" caption="Zero-egress Sovereign Appliance" badge="--offline" />
            </div>
          </div>

          <div className="hm-plate pt-ma-band">
            <div>
              <span className="pt-badge">Transaction &amp; Board Due Diligence</span>
              <h3>Episodic M&amp;A Technical Due Diligence</h3>
              <p>Transitive copyleft license contamination paths, CycloneDX 1.6 SBOM &amp; AIBOM, reachable CVEs, legal data-room manifest and executive board brief — sold per engagement.</p>
            </div>
            <ul className="pt-ma-list">
              {MA_PACKS.map((m) => (
                <li key={m.id}>
                  <strong>{m.name}</strong>
                  <PaidOnly><span>{priceLine(m)}</span></PaidOnly>
                </li>
              ))}
            </ul>
            <Link className="btn-secondary hm-btn min-h-11" href="/packs">Inspect M&amp;A Packs</Link>
          </div>
        </div>
      </section>
    </main>
  );
}
