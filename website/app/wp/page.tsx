// WordPress enterprise verification hub — lives at /wp until wp.gatetest.io
// subdomain DNS lands (Boss Rule #2 — Craig).

import "../home.css";
import "../home-lower.css";
import "../home-flagship.css";
import "./wp-flagship.css";
import Link from "next/link";
import { UrlScanFlow } from "@/app/components/UrlScanFlow";
import FocusScanButton from "@/app/components/FocusScanButton";
import { BuyLink } from "@/app/components/BuyLink";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { siteUrl } from "@/app/lib/site-url";
import { SalesClosedNote, SalesGate } from "@/app/components/SalesGate";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, faqSchema, jsonLd } from "@/app/lib/seo/schema";
import siteStats from "../data/site-stats.json";
import { CLI_QUICK_COMMAND } from "../lib/distribution";
import { WpPresubmitForm } from "./WpPresubmitForm";
import { WpServiceShowcase } from "./WpServiceShowcase";
import { AGENCY_RULES, CERT_RULES, WP_AGENCY, WP_CERT, WP_DONTS, WP_FAQ, WP_PAINKILLERS, WP_SERVICES, WP_TIERS } from "./wp-data";

const WP_CHECKS = siteStats.suites.wp;

export const metadata = {
  alternates: { canonical: siteUrl("/wp") },
  title: "GateTest for WordPress — Live Site Security, Plugin Pre-Submit & Agency Gate",
  description:
    "Verify WordPress sites, WordPress.org plugin releases, and agency deployments in one deterministic platform. Live URL health scan, plugin .zip validator, and offline PHP AST packs.",
};

export default function WordPressLanding() {
  const wpSchema = [
    breadcrumbSchema([{ name: "Home", path: "/" }, { name: "WordPress" }]),
    faqSchema(WP_FAQ),
  ];

  return (
    <main className="hm">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(wpSchema) }} /* gluecron:allow-static-scan — ld+json built from constant page data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: host pragma namespace */ />

      <section className="wpf-hero" aria-labelledby="wpf-h1">
        <div className="hm-in">
          <div className="wpf-hero-grid">
            <div>
              <span className="hfl-eyebrow">WordPress Security, Health &amp; Agency Gate</span>
              <h1 id="wpf-h1">Verify every WordPress site, plugin release, and agency deploy.</h1>
              <p className="wpf-lede">
                One deterministic platform for WordPress owners, agencies, and plugin authors: run {WP_CHECKS} live site
                health checks without installing a plugin, validate WordPress.org release .zip archives before review,
                or gate every client deploy offline with PHP AST and N-1 update diff packs.
              </p>
              <div className="wpf-actions">
                <FocusScanButton className="btn-cta hm-btn wpf-btn">Scan my WordPress site</FocusScanButton>
                <a className="btn-secondary hm-btn wpf-btn" href="#presubmit">Validate a plugin .zip</a>
                <BuyLink tier="wp_health" label="Unlock the full report" className="btn-primary hm-btn wpf-btn" />
              </div>
              <p className="wpf-meta">No account or plugin needed for the live URL scan. Every report lists PASSED, BLOCKED, and NOT CHECKED explicitly.</p>
            </div>

            <div id="scan" className="hfl-stage scroll-mt-24">
              <div className="hfl-window">
                <div className="hfl-chrome">
                  <div className="hfl-dots" aria-hidden="true"><i data-finding /><i /><i /></div>
                  <span className="hfl-url">Live WordPress URL Scanner · {WP_CHECKS} checks</span>
                </div>
                <div className="wpf-scan-body">
                  <UrlScanFlow
                    suite="wp"
                    endpoint="/api/wp/scan"
                    streamEndpoint="/api/wp/scan/stream"
                    recommendEndpoint="/api/scan/recommend"
                    brandLabel="WordPress scan"
                  />
                </div>
              </div>
            </div>
          </div>

          <dl className="hm-plate wpf-stats" aria-label="WordPress platform capabilities">
            <div><dt>Live URL Suite</dt><dd>{WP_CHECKS}</dd></div>
            <div><dt>Agency Pack Rules</dt><dd>{AGENCY_RULES.length}</dd></div>
            <div><dt>Plugin Cert Gates</dt><dd>{CERT_RULES.length}</dd></div>
            <div><dt>Core Engine Modules</dt><dd>{TOTAL_MODULES}</dd></div>
          </dl>
        </div>
      </section>

      <section id="services" className="hm-section hfl-showcase" aria-labelledby="wpf-svc-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Four Dedicated WordPress Surfaces</span>
              <h2 id="wpf-svc-h" className="hm-h2 hm-h2-wide">Everything we check for WordPress — clearly separated by workflow.</h2>
            </div>
            <p className="hm-lede">Switch between live-site auditing, WordPress.org plugin pre-submit validation, agency pre-deploy gates, and release certification.</p>
          </div>
          <WpServiceShowcase services={WP_SERVICES} />
        </div>
      </section>

      <section id="presubmit" className="hm-section scroll-mt-24" aria-labelledby="wpf-pre-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">WordPress.org Submission Readiness</span>
              <h2 id="wpf-pre-h" className="hm-h2 hm-h2-wide">WordPress.org plugin pre-submit validator.</h2>
            </div>
            <p className="hm-lede">Upload a plugin .zip archive to inspect PHP files and readme.txt before submitting to WordPress.org. Archives are removed immediately after the check.</p>
          </div>
          <div className="hfl-stage">
            <div className="hfl-window">
              <div className="hfl-chrome">
                <div className="hfl-dots" aria-hidden="true"><i data-finding /><i /><i /></div>
                <span className="hfl-url">POST /api/wp/presubmit · Max 10 MiB .zip</span>
              </div>
              <div className="wpf-scan-body"><WpPresubmitForm /></div>
            </div>
          </div>
        </div>
      </section>

      <section id="packs" className="hm-section" aria-labelledby="wpf-packs-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Zero-Egress Offline PHP AST Packs</span>
              <h2 id="wpf-packs-h" className="hm-h2 hm-h2-wide">Deterministic code gates for WordPress agencies and plugin teams.</h2>
            </div>
            <p className="hm-lede">Run directly in CI or locally with --offline. Outputs Markdown, HTML, JSON, and SARIF with zero source code leaving your infrastructure.</p>
          </div>
          <div className="wpf-pack-grid">
            <article id="agency-pack" className="hm-plate wpf-pack-card scroll-mt-24">
              <div className="wpf-pack-top">
                <span className="hfl-eyebrow">Agency &amp; Retainer Fleets</span>
                <span className="hfl-pill hfl-pill-pass">--offline · {AGENCY_RULES.length} rules</span>
              </div>
              <h3>{WP_AGENCY?.name ?? "WordPress Plugin Pre-Deploy Check"}</h3>
              <p>{WP_AGENCY?.description}</p>
              <ul className="wpf-rule-list">
                {AGENCY_RULES.map((r) => <li key={r.id}>{r.id}</li>)}
              </ul>
              <pre className="hfl-pre">{`${CLI_QUICK_COMMAND} --offline --pack wordpress-agency`}</pre>
            </article>

            <article id="plugin-cert" className="hm-plate wpf-pack-card scroll-mt-24">
              <div className="wpf-pack-top">
                <span className="hfl-eyebrow">WordPress.org &amp; Commercial Plugins</span>
                <span className="hfl-pill hfl-pill-pass">--offline · {CERT_RULES.length} gates</span>
              </div>
              <h3>{WP_CERT?.name ?? "WordPress Plugin Pre-Release Check"}</h3>
              <p>{WP_CERT?.description}</p>
              <ul className="wpf-rule-list">
                {CERT_RULES.map((r) => <li key={r.id}>{r.id}</li>)}
              </ul>
              <pre className="hfl-pre">{`${CLI_QUICK_COMMAND} --offline --pack wordpress-plugin-cert`}</pre>
            </article>
          </div>
        </div>
      </section>

      <section id="looks" className="hm-section scroll-mt-24" aria-labelledby="wpf-looks-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Live Site Attack Surface</span>
              <h2 id="wpf-looks-h" className="hm-h2 hm-h2-wide">What the live WordPress scanner checks first.</h2>
            </div>
            <p className="hm-lede">Every finding explains why it matters in plain English and gives concrete remediation steps for your developer or agency.</p>
          </div>
          <div className="wpf-cards-4">
            {WP_PAINKILLERS.map(({ title, pain, what }) => (
              <div key={title} className="hm-plate wpf-card">
                <h3>{title}</h3>
                <p><strong>Why it matters: </strong>{pain}</p>
                <p><strong>What we check: </strong>{what}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <SalesGate
        closed={
          <section className="hm-section" aria-labelledby="wpf-price-h">
            <div className="hm-in">
              <span className="hfl-eyebrow">Free Preview Live Today</span>
              <h2 id="wpf-price-h" className="hm-h2 hm-h2-wide">What the free WordPress scan gives you.</h2>
              <p className="hm-lede">The top three most urgent issues, a plain-language summary, and the WordPress.org plugin .zip pre-submit validator — with no account required.</p>
              <div style={{ marginTop: 18 }}><SalesClosedNote /></div>
            </div>
          </section>
        }
      >
        <section className="hm-section" aria-labelledby="wpf-price-h">
          <div className="hm-in">
            <div className="hfl-head">
              <div>
                <span className="hfl-eyebrow">Pay Per Scan · No Subscription</span>
                <h2 id="wpf-price-h" className="hm-h2 hm-h2-wide">Honest per-scan WordPress pricing.</h2>
              </div>
              <p className="hm-lede">Run a scan after plugin updates or quarterly checkups. One-time payment via Stripe, or cover entire client fleets with Enterprise packs.</p>
            </div>
            <div className="wpf-cards-2">
              {WP_TIERS.map((tier) => (
                <div key={tier.name} className="hm-plate wpf-card">
                  <h3>{tier.name}</h3>
                  <p><span className="wpf-tier-price">{tier.price}</span> {tier.cadence}</p>
                  <ul className="wpf-tier-list">{tier.includes.map((line) => <li key={line}>{line}</li>)}</ul>
                </div>
              ))}
            </div>
          </div>
        </section>
      </SalesGate>

      <section className="hm-section" aria-labelledby="wpf-donts-h">
        <div className="hm-in">
          <div className="hfl-head">
            <div>
              <span className="hfl-eyebrow">Clear Operational Boundaries</span>
              <h2 id="wpf-donts-h" className="hm-h2 hm-h2-wide">Three things we tell you up front.</h2>
            </div>
            <p className="hm-lede">Hidden limits discovered after a scan kill trust. Here is exactly where GateTest stops.</p>
          </div>
          <div className="wpf-cards-3">
            {WP_DONTS.map((d) => (
              <div key={d.title} className="hm-plate wpf-card">
                <h3>{d.title}</h3>
                <p>{d.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="wpf-faq-h">
        <div className="hm-in">
          <span className="hfl-eyebrow">Questions</span>
          <h2 id="wpf-faq-h" className="hm-h2 hm-h2-wide">WordPress verification FAQ.</h2>
          <dl className="wpf-faq" style={{ marginTop: 28 }}>
            {WP_FAQ.map((item) => (
              <div key={item.q} className="hm-plate wpf-faq-item">
                <dt>{item.q}</dt>
                <dd>{item.a}</dd>
              </div>
            ))}
          </dl>
        </div>
      </section>

      <section className="hm-section" aria-labelledby="wpf-close-h">
        <div className="hm-in">
          <div className="hm-plate wpf-close-box">
            <div>
              <h2 id="wpf-close-h">Ready to verify your WordPress stack?</h2>
              <p>Run a live URL health check above, validate a plugin .zip, or explore our full enterprise verification suite.</p>
            </div>
            <div className="wpf-actions" style={{ marginTop: 0 }}>
              <FocusScanButton className="btn-cta hm-btn wpf-btn">Scan my WordPress site</FocusScanButton>
              <Link className="btn-secondary hm-btn wpf-btn" href="/product">Full Platform Catalog</Link>
              <Link className="btn-secondary hm-btn wpf-btn" href="/enterprise">Agency &amp; Enterprise</Link>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
