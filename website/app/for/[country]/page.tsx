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
import { SceneBackdrop } from "../../components/visual/SceneBackdrop";
import { Atmosphere } from "../../components/visual/Atmosphere";
import "../../home.css";
import "../../home-lower.css";
import "../country.css";
import "../country-personal.css";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { ScanCta, PaidOnly } from "@/app/components/ScanCta";
import { BuyLink } from "@/app/components/BuyLink";
import { PaidPlans } from "../_parts/PaidPlans";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { tierPrice } from "@/app/lib/format-price";
import { CLI_QUICK_COMMAND } from "@/app/lib/distribution";
import { moduleLabel } from "@/app/lib/module-label";
import { offersWhenOpen, schemaPrice } from "@/app/lib/seo/offers";
import { breadcrumbSchema, faqSchema, jsonLd } from "@/app/lib/seo/schema";
import { proof, MEASURED_ON, ticked } from "@/app/components/home/home-data";
import { HomeHeld } from "@/app/components/home/HomeHeld";
import { HomeWhere } from "@/app/components/home/HomeWhere";
import { Runs } from "@/app/preview/_components/Runs";
import { countryFaq, countryMetadata } from "./seo";
import { getProfile, formatDate } from "../profiles";
import { Journey } from "../_parts/Journey";
import { Stacks } from "../_parts/Stacks";
import { BuiltWithYou } from "../_parts/BuiltWithYou";
import { EnterpriseBand } from "../_parts/EnterpriseBand";

interface PageParams {
  params: Promise<{ country: string }>;
}

// Total live module count, imported from the one definition. The test
// tests/marketing-country-pages.test.js asserts it equals the measured
// `gatetest --list` count, so it cannot quietly go stale.
const MODULE_COUNT = TOTAL_MODULES;

const MERJAX_URL = "https://merjax.com";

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

/**
 * What the gate catches. Each line is the module's own description in
 * website/app/components/howitworks/modules-data.ts (the one definition);
 * each link is a route that exists.
 */
const CAPABILITIES = [
  { title: "Secrets", line: "AWS keys, GitHub tokens, Stripe keys, passwords, private keys and database strings, caught before they are committed.", href: "/modules/secrets", tag: "secrets" },
  { title: "Supply chain", line: "A live advisory lookup for every pinned dependency in your lockfiles, malicious-package reports included.", href: "/modules/cve-feed", tag: "cveFeed" },
  { title: "Injection and taint", line: "User input followed to dangerous sinks, across files and module boundaries.", href: "/modules/cross-file-taint", tag: "crossFileTaint" },
  { title: "Accessibility", line: "A WCAG 2.2 automated audit: missing alt text, ARIA labels, keyboard traps and heading hierarchy.", href: "/modules/accessibility", tag: "accessibility" },
  { title: "Performance", line: "Dependency count, bundle size and image optimisation checks.", usLine: "Dependency count, bundle size and image optimization checks.", href: "/modules/performance", tag: "performance" },
  { title: "AI-written code", line: "Unfinished work dressed as done: empty bodies, fake-success functions, filler copy and generated-UI tells.", href: "/no-slop", tag: "noSlop" },
];


export default async function CountryPage({ params }: PageParams) {
  const { country } = await params;
  const data = getCountryBySlug(country);
  const profile = getProfile(country);
  if (!data || !profile) notFound();

  const faq = countryFaq(data);
  const org = data.ogLocale === "en_US" || data.ogLocale === "en_CA" ? "organization" : "organisation";
  const us = org === "organization";
  const s = proof.scan;
  const measuredOn = formatDate(MEASURED_ON, profile.dateLocale);
  const tableRows = data.complianceBullets.slice(0, 3);
  // off-by-default: 2026-11-19 launch badges are a public claim that is true only after a launch happens (class d); docs/ops/FEATURE-SWITCHES.md
  const showLaunchBadges = process.env.NEXT_PUBLIC_LAUNCH_HN === "1";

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

  return (
    <main className="hm fc">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(softwareJsonLd) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumbJsonLd) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(faqSchema(faq)) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />

      <section className="fc-prod">
        <SceneBackdrop scene="country" priority side="veil" />
        <div className="hm-in">
          <nav aria-label="Breadcrumb">
            <ol className="fc-crumbs">
              <li><Link href="/">GateTest</Link></li>
              <li><Link href="/for">By country and stack</Link></li>
              <li aria-current="page">{data.name}</li>
            </ol>
          </nav>
          <div className="fc-prod-grid">
            <div className="fc-prod-copy">
              <p className="fc-eyebrow">{profile.eyebrow}</p>
              <h1 className="fc-h1">{profile.headline}</h1>
              <p className="fc-lede">{profile.lede}</p>
              <p className="fc-sub">{MODULE_COUNT} modules, one verdict, and a plain list of anything the scan could not check.</p>
              <div className="fc-acts">
                <ScanCta href="/scan" className="btn-cta hm-btn" label="Scan your repository free" />
                <a href="#held" className="btn-secondary hm-btn">See a real report</a>
              </div>
            </div>
            <div className="hm-plate fc-live">
              <p className="fc-live-h">A real scan: OWASP NodeGoat, {s.checks} checks</p>
              <dl className="hm-tally">
                <div data-finding><dt>Blocking</dt><dd className="hm-hot">{s.blocking}</dd></div>
                <div><dt>Passed</dt><dd>{s.passed}</dd></div>
                <div><dt>Found</dt><dd>{s.found}</dd></div>
                <div><dt>Not checked</dt><dd>{s.notChecked}</dd></div>
              </dl>
              <ul className="fc-live-list" aria-label="Three of the blocking findings">
                {proof.findings.slice(0, 3).map((f) => (
                  <li key={`${f.ruleId}:${f.file}:${f.line}`} data-finding>
                    <i className="hm-found-mark" aria-hidden="true" />
                    <span>
                      <b>{ticked(f.title)}</b>
                      <code>{f.file}:{f.line}</code>
                    </span>
                  </li>
                ))}
              </ul>
              <p className="fc-live-note">Measured {measuredOn} with GateTest {proof.engineVersion}.</p>
            </div>
          </div>
        </div>
      </section>

      <Journey org={org} />
      <HomeHeld />
      <Stacks modules={profile.stackModules} note={profile.stackNote} />

      <section className="atm-host fc-sec" aria-labelledby="fc-catch">
        <Atmosphere variant="grid" />
        <div className="hm-in">
          <h2 id="fc-catch" className="fc-h2 font-display">What it catches</h2>
          <p className="fc-intro">Each check names the file, the line and the rule. Open one to see what it looks for.</p>
          <ul className="fc-caps hm-plate">
            {CAPABILITIES.map((c) => (
              <li key={c.tag}>
                <Link href={c.href}>
                  <h3>{c.title}</h3>
                  <p>{us && "usLine" in c ? c.usLine : c.line}</p>
                  <code className="fc-mod">{moduleLabel(c.tag)}</code>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>


      <BuiltWithYou teamLine={profile.teamLine} zoneNote={profile.zoneNote} />

      <HomeWhere>
        <Runs />
      </HomeWhere>
      <div className="hm-in"><p className="hm-note">Using Merjax? Run the CLI in your repository&apos;s CI workflow today; the one-click connect is not open yet (<a href="/connect/merjax">status</a>). Host: <a href={MERJAX_URL} rel="noopener noreferrer">merjax.com</a>.</p></div>

      <section className="atm-host fc-sec fc-obl" aria-labelledby="fc-built">
        <Atmosphere variant="contour" />
        <div className="hm-in">
          <details className="fc-built hm-plate">
            <summary id="fc-built">Your obligations, mapped<span className="fc-built-reg">{data.primaryRegulation}</span></summary>
            <div className="fc-built-body">
              <p>{data.whyGateTestFits}</p>
              {profile.regulationPages.length > 0 && (
                <p>Read more: {profile.regulationPages.map((r, i) => (<span key={r.slug}>{i > 0 ? ", " : ""}<Link href={`/regulation/${r.slug}`}>{r.label}</Link></span>))}.</p>
              )}
              <div className="fc-tablewrap">
                <table className="fc-table">
                  <caption className="sr-only">GateTest checks mapped to {data.name} rules</caption>
                  <thead>
                    <tr><th scope="col">Rule</th><th scope="col">GateTest check</th><th scope="col">Source</th></tr>
                  </thead>
                  <tbody>
                    {tableRows.map((b) => (
                      <tr key={b.clause}>
                        <th scope="row">{b.clause}</th>
                        <td><code className="fc-mod">{moduleLabel(b.module)}</code> {b.explanation}</td>
                        <td><a href={b.source} rel="noopener noreferrer" target="_blank">Read<span className="sr-only"> the source for {b.clause} (opens in a new tab)</span></a></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <ul className="fc-notes-list">
                <li>GateTest is a code-quality and security scanner, not a compliance auditor, and it offers no SOC 2 compliance scan and no penetration testing. Any audit needs a qualified human assessor.</li>
                {data.countryCaveats.map((c) => (<li key={c}>{c}</li>))}
              </ul>
              <ul className="fc-sources">
                {data.sources.map((src) => (
                  <li key={src.url}>
                    <a href={src.url} rel="noopener noreferrer" target="_blank">{src.label}<span className="sr-only"> (opens in a new tab)</span></a>
                  </li>
                ))}
              </ul>
              <p className="fc-checked">Sources last checked <time dateTime={COUNTRY_FACTS_REVIEWED}>{COUNTRY_FACTS_REVIEWED}</time>. Law changes: check the source before you rely on a clause.</p>
            </div>
          </details>
        </div>
      </section>

      <section className="atm-host fc-sec" aria-labelledby="fc-faq">
        <Atmosphere variant="glow" />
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

      <PaidPlans team={`${data.name} team`} />

      <EnterpriseBand line={profile.enterpriseLine} />

      <section className="fc-close" aria-labelledby="fc-close">
        <div className="hm-in">
          <div className="hm-plate fc-close-plate">
            <h2 id="fc-close" className="fc-h2 font-display">Put the gate in front of your next pull request</h2>
            <p>
              <PaidOnly closed={<>Free preview scan, no signup.</>}>{tierPrice("quick")} Quick scan, no signup. One-time charge per scan; per-scan tiers need no subscription.</PaidOnly>
            </p>
            <div className="fc-acts">
              <ScanCta href="/scan" className="btn-cta hm-btn" label={`Run a ${data.name} scan`} from={false} />
              <BuyLink tier="full" label="Buy a Full Scan" className="btn-secondary hm-btn" />
              <Link href="/modules" className="btn-secondary hm-btn">See all {MODULE_COUNT} modules</Link>
            </div>
          </div>
          {showLaunchBadges && (
            <ul className="fc-badges"><li>As featured on Hacker News &amp; Product Hunt</li></ul>
          )}
          <aside aria-label="Other countries">
            <ul className="fc-links">
              <li>Also for:</li>
              {COUNTRIES.filter((c) => c.slug !== data.slug).map((c) => (
                <li key={c.slug}><Link href={`/for/${c.slug}`}>{c.name}</Link></li>
              ))}
            </ul>
          </aside>
        </div>
      </section>
    </main>
  );
}
