import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { SITE_URL } from "@/app/lib/site-url";
import {
  COUNTRIES,
  COUNTRY_FACTS_REVIEWED,
  getAllCountrySlugs,
  getCountryBySlug,
} from "../countries";
import "../../home.css";
import "../country.css";
import { FcImage } from "../FcImage";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { ScanCta, PaidOnly, SalesLine } from "@/app/components/ScanCta";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { QUICK_TIER_MODULES } from "@/app/lib/public-facts";
import { tierPrice } from "@/app/lib/format-price";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { breadcrumbSchema, faqSchema } from "@/app/lib/seo/schema";
import { countryFaq, countryMetadata } from "./seo";

interface PageParams {
  params: Promise<{ country: string }>;
}

// Total live module count, imported from the one definition. The test
// tests/marketing-country-pages.test.js asserts it equals the measured
// `gatetest --list` count, so it cannot quietly go stale.
const MODULE_COUNT = TOTAL_MODULES;

const HERO = "/images/home/hero-1800.webp";
const HERO_SMALL = "/images/home/hero-960.webp";
const CLOSE = "/images/home/passed-1600.webp";
const CLOSE_SMALL = "/images/home/passed-900.webp";

export async function generateStaticParams(): Promise<{ country: string }[]> {
  return getAllCountrySlugs().map((country) => ({ country }));
}

export async function generateMetadata({ params }: PageParams): Promise<Metadata> {
  const { country } = await params;
  const data = getCountryBySlug(country);
  if (!data) {
    return { title: "Country not found — GateTest" };
  }
  return countryMetadata(data);
}

function moduleToSlug(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1-$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

// Hand-curated one-line descriptions for the topThreeModules cards.
// Keeps the page server-renderable without re-importing the full modules
// catalog. Source: website/app/components/howitworks/modules-data.ts.
const MODULE_BLURBS: Record<string, string> = {
  secrets:
    "AWS keys, GitHub tokens, Stripe keys, passwords, private keys, DB strings — caught before commit.",
  logPii:
    "Credentials, tokens, request bodies and sensitive identifiers logged in plaintext.",
  dependencies:
    "Supply-chain hygiene across npm, pip, Pipenv, Poetry, go.mod, Cargo, Bundler, Composer, Maven, Gradle.",
  webHeaders:
    "CSP, HSTS, X-Frame-Options and CORS misconfiguration in your framework and server config files.",
  tlsSecurity:
    "rejectUnauthorized: false, verify=False, NODE_TLS_REJECT_UNAUTHORIZED=0 and other MITM-shipping shapes.",
  envVars:
    "Cross-references .env.example with process.env reads. Flags NEXT_PUBLIC_* / VITE_* client-bundled keys.",
};

function getModuleBlurb(name: string): string {
  return MODULE_BLURBS[name] ?? `${name} module — runs as part of the GateTest scan suite.`;
}

export default async function CountryPage({ params }: PageParams) {
  const { country } = await params;
  const data = getCountryBySlug(country);
  if (!data) notFound();

  const faq = countryFaq(data);

  const softwareJsonLd = {
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: `GateTest for ${data.name}`,
    applicationCategory: "DeveloperApplication",
    operatingSystem: "Cross-platform",
    description: data.metaDescription,
    offers: offersWhenOpen({
      "@type": "Offer",
      price: schemaPrice("quick"),
      priceCurrency: "USD",
      url: `${SITE_URL}/scan`,
    }),
    publisher: { "@type": "Organization", name: "GateTest", url: SITE_URL },
  };

  const breadcrumbJsonLd = breadcrumbSchema([
    { name: "GateTest", path: "/" },
    { name: "By country and stack", path: "/for" },
    { name: data.name },
  ]);

  // off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
  const showLaunchBadges = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";

  return (
    <main className="hm fc">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(softwareJsonLd) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }} />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(faqSchema(faq)) }} />

      <header className="fc-hero">
        <div className="fc-hero-art" aria-hidden="true">
          <FcImage className="fc-hero-img" small={HERO_SMALL} smallWidth={960} large={HERO} width={1800} height={1007} priority />
        </div>
        <div className="fc-hero-scrim" aria-hidden="true" />
        <div className="hm-in fc-hero-in">
          <nav aria-label="Breadcrumb">
            <ol className="fc-crumbs">
              <li><Link href="/">GateTest</Link></li>
              <li><Link href="/for">By country and stack</Link></li>
              <li aria-current="page">{data.name}</li>
            </ol>
          </nav>
          <div className="fc-hero-body">
            <span className="fc-code hm-plate" aria-hidden="true">{data.flag}</span>
            <h1 className="fc-h1">GateTest for {data.name}</h1>
            <p className="fc-lede">{data.whyGateTestFits}</p>
            <div className="fc-acts">
              <ScanCta href="/scan" className="btn-cta hm-btn" label="Run a scan" />
              <Link href="/modules" className="btn-secondary hm-btn">See the modules</Link>
            </div>
          </div>
        </div>
      </header>

      <div className="hm-in fc-figs">
        <div className="hm-plate fc-plate">
          <dl className="fc-figrow">
            <div>
              <dt>Regimes on this page</dt>
              <dd className="fc-fig-text font-display">{data.primaryRegulation}</dd>
            </div>
            <div>
              <dt>Clauses tied to a module</dt>
              <dd className="stat-num">{data.complianceBullets.length}</dd>
            </div>
            <div>
              <dt>Sources checked</dt>
              <dd className="fc-fig-text font-display"><time dateTime={COUNTRY_FACTS_REVIEWED}>{COUNTRY_FACTS_REVIEWED}</time></dd>
            </div>
          </dl>
        </div>
      </div>

      <section className="fc-sec fc-sec-first" aria-labelledby="fc-clauses">
        <div className="hm-in">
          <h2 id="fc-clauses" className="fc-h2 font-display">What GateTest flags for {data.primaryRegulation}</h2>
          <p className="fc-intro">
            Each row ties one module to one clause and says what the module looks for in code. The link on each row is the primary source for that clause.{" "}
            {data.regulationInternalSlug ? (
              <Link href={`/regulation/${data.regulationInternalSlug}`}>Deep-dive on the regulation</Link>
            ) : (
              <a href={data.regulationLink} rel="noopener noreferrer" target="_blank">Official source</a>
            )}
          </p>
          <ul className="fc-rows hm-plate">
            {data.complianceBullets.map((b) => (
              <li key={b.clause}>
                <code className="fc-mod">{b.module}</code>
                <div>
                  <h3>{b.clause}</h3>
                  <p>{b.explanation}</p>
                  <div className="fc-src"><a href={b.source} rel="noopener noreferrer" target="_blank">Read the source<span className="sr-only"> for {b.clause} (opens in a new tab)</span></a></div>
                </div>
              </li>
            ))}
          </ul>
          <div className="fc-notes hm-plate">
            <h3 className="fc-notes-h"><span className="hm-ring" aria-hidden="true" />What GateTest does not check</h3>
            <ul>
              <li>
                <span className="hm-ring" aria-hidden="true" />
                <span>GateTest is a code-quality and security scanner, not a compliance auditor. It offers no SOC 2 compliance scan and no penetration testing, and any audit needs a qualified human assessor.</span>
              </li>
              {data.countryCaveats.map((c) => (
                <li key={c}>
                  <span className="hm-ring" aria-hidden="true" />
                  <span>{c}</span>
                </li>
              ))}
            </ul>
          </div>
        </div>
      </section>

      <section className="fc-sec" aria-labelledby="fc-top">
        <div className="hm-in">
          <h2 id="fc-top" className="fc-h2 font-display">The three modules to start with in {data.name}</h2>
          <p className="fc-intro">A scan runs every module that applies to your repository, out of {MODULE_COUNT} in the engine. These three tie most closely to the clauses above.</p>
          <ul className="fc-top hm-plate">
            {data.topThreeModules.map((mod) => (
              <li key={mod}>
                <Link href={`/modules/${moduleToSlug(mod)}`}>
                  <code className="fc-mod">{mod}</code>
                  <p>{getModuleBlurb(mod)}</p>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="fc-sec" aria-labelledby="fc-who">
        <div className="hm-in">
          <h2 id="fc-who" className="fc-h2 font-display">Who this is for in {data.name}</h2>
          <ul className="fc-who hm-plate">
            {data.useCases.map((uc) => (
              <li key={uc}>
                <span className="hm-orb" aria-hidden="true" />
                <span>{uc}</span>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="fc-sec" aria-labelledby="fc-faq">
        <div className="hm-in">
          <h2 id="fc-faq" className="fc-h2 font-display">Questions from {data.name} teams</h2>
          <div className="fc-faq hm-plate">
            {faq.map((f) => (
              <details key={f.q}>
                <summary>{f.q}</summary>
                <p>{f.a}</p>
              </details>
            ))}
          </div>
        </div>
      </section>

      <section className="fc-sec" aria-labelledby="fc-sources">
        <div className="hm-in">
          <h2 id="fc-sources" className="fc-h2 font-display">Sources</h2>
          <p className="fc-intro">Every regulation named on this page, at the regulator or the legislation. Last checked <time dateTime={COUNTRY_FACTS_REVIEWED}>{COUNTRY_FACTS_REVIEWED}</time>. Law changes: check the source before you rely on a clause.</p>
          <ul className="fc-sources">
            {data.sources.map((s) => (
              <li key={s.url}>
                <a href={s.url} rel="noopener noreferrer" target="_blank">{s.label}<span className="sr-only"> (opens in a new tab)</span></a>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section className="fc-sec" aria-labelledby="fc-price">
        <div className="hm-in">
          <h2 id="fc-price" className="fc-h2 font-display">Pricing</h2>
          <p className="fc-intro"><PaidOnly>{`Starting at ${tierPrice("quick")} USD, one-time, charged via Stripe at checkout.`}</PaidOnly></p>
          <SalesLine className="mt-4" />
          <ul className="fc-price hm-plate">
            {[
              { tier: "Quick", price: tierPrice("quick"), modules: `${QUICK_TIER_MODULES} modules` },
              { tier: "Full", price: tierPrice("full"), modules: `${HOSTED_FULL_SCAN_MODULES} of ${MODULE_COUNT} modules, scan only` },
              { tier: "Scan + Fix", price: tierPrice("scan_fix"), modules: "+ AI auto-fix PR + pair review" },
              { tier: "Forensic", price: tierPrice("nuclear"), modules: "+ per-finding diagnosis + CISO report" },
            ].map((p) => (
              <li key={p.tier}>
                <b>{p.tier}</b>
                <strong className="stat-num">{p.price}</strong>
                <span>{p.modules}</span>
              </li>
            ))}
          </ul>
          <ul className="fc-badges">
            <li>CLI is MIT-licensed</li>
            <li>GitHub Action on the GitHub Marketplace</li>
            {showLaunchBadges && <li>As featured on Hacker News &amp; Product Hunt</li>}
          </ul>
        </div>
      </section>

      <section className="fc-close" aria-labelledby="fc-close">
        <FcImage className="fc-close-img" small={CLOSE_SMALL} smallWidth={900} large={CLOSE} width={1600} height={895} />
        <div className="hm-in">
          <div className="hm-plate fc-close-plate">
            <h2 id="fc-close" className="fc-h2 font-display">Try it on your own repo</h2>
            <p>
              <PaidOnly closed={<>Free preview scan, no signup.</>}>{tierPrice("quick")} Quick scan, no signup. One-time charge per scan; per-scan tiers need no subscription (Continuous, $49/mo, is optional if you want every push scanned).</PaidOnly>
            </p>
            <div className="fc-acts">
              <ScanCta href="/scan" className="btn-cta hm-btn" label={`Run a ${data.name} scan`} from={false} />
            </div>
          </div>
          <nav aria-label="Other countries">
            <ul className="fc-links">
              <li>Also for:</li>
              {COUNTRIES.filter((c) => c.slug !== data.slug).map((c) => (
                <li key={c.slug}><Link href={`/for/${c.slug}`}>{c.name}</Link></li>
              ))}
            </ul>
          </nav>
        </div>
      </section>
    </main>
  );
}
