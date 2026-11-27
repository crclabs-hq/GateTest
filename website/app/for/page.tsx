import type { Metadata } from "next";
import Link from "next/link";
import { COUNTRIES } from "./countries";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import "../home.css";
import "./country.css";
import "./country-personal.css";
import { getProfile } from "./profiles";
import { Journey } from "./_parts/Journey";
import { BuiltWithYou } from "./_parts/BuiltWithYou";
import { EnterpriseBand } from "./_parts/EnterpriseBand";
import { SceneBackdrop } from "../components/visual/SceneBackdrop";
import { Atmosphere } from "../components/visual/Atmosphere";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { ScanCta, PaidOnly } from "@/app/components/ScanCta";
import { BuyLink } from "@/app/components/BuyLink";
import { PaidPlans } from "./_parts/PaidPlans";
import { tierPrice } from "@/app/lib/format-price";
import { breadcrumbSchema, collectionPageSchema, jsonLd, withDefaultOgImage } from "@/app/lib/seo/schema";

// Total live module count — single source of truth, see module-count.ts.
const MODULE_COUNT = TOTAL_MODULES;


const FRAMEWORK_PAGES = [
  { slug: "nextjs", name: "Next.js", note: "App Router, Server Actions, config files" },
  { slug: "typescript", name: "TypeScript", note: "tsconfig strictness, any-leak detection" },
  { slug: "nodejs", name: "Node.js", note: "Express, Fastify, NestJS, runtime patterns" },
];

const TITLE = "GateTest by country and stack: scans for your market";
const DESCRIPTION = `Pick your country or stack. GateTest's ${MODULE_COUNT} modules, framed for US, UK, EU, Australian, New Zealand, Singapore and Canadian rules, plus Next.js, TypeScript and Node.js.`;

export const metadata: Metadata = withDefaultOgImage({
  title: TITLE,
  description: DESCRIPTION,
  alternates: {
    canonical: "/for",
  },
  openGraph: {
    title: TITLE,
    description: DESCRIPTION,
    url: "/for",
    siteName: "GateTest",
    type: "website",
  },
});

export default function ForIndex() {
  const breadcrumb = breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "By country and stack" }]);
  const collection = collectionPageSchema({
    name: "GateTest by country and stack",
    description: DESCRIPTION,
    path: "/for",
    items: [
      ...COUNTRIES.map((c) => ({ name: `GateTest for ${c.name}`, path: `/for/${c.slug}` })),
      ...FRAMEWORK_PAGES.map((f) => ({ name: `GateTest for ${f.name}`, path: `/for/${f.slug}` })),
    ],
  });

  return (
    <main className="hm fc">
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(breadcrumb) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(collection) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />

      <section className="fc-hero">
        <SceneBackdrop scene="country" priority side="start" />
        <div className="hm-in fc-hero-in">
          <nav aria-label="Breadcrumb">
            <ol className="fc-crumbs">
              <li><Link href="/">GateTest</Link></li>
              <li aria-current="page">By country and stack</li>
            </ol>
          </nav>
          <div className="fc-hero-body">
            <h1 className="fc-h1">Built for the team you are, wherever you ship.</h1>
            <p className="fc-lede">
              One scan on every pull request, from your first command to an organization-wide record. Pick your country or stack and start from what teams like yours ship.
            </p>
            <div className="fc-acts">
              <ScanCta href="/scan" className="btn-cta hm-btn" label="Run a scan" />
              <Link href="/modules" className="btn-secondary hm-btn">See the modules</Link>
            </div>
          </div>
        </div>
      </section>

      <section className="atm-host fc-sec fc-sec-first" aria-labelledby="fc-countries">
        <Atmosphere variant="grid" />
        <div className="hm-in">
          <h2 id="fc-countries" className="fc-h2 font-display">By country</h2>
          <p className="fc-intro">Each page speaks to teams there: the stacks to start with, a path from first scan to enterprise, and your local rules mapped at the end, each with a link to the regulator or the legislation.</p>
          <ul className="fc-cards">
            {COUNTRIES.map((c) => {
              const prof = getProfile(c.slug);
              return (
                <li key={c.slug} className="hm-plate">
                  <Link href={`/for/${c.slug}`}>
                    <span className="fc-index-code">{c.flag}</span>
                    <h3>{c.name}</h3>
                    <p>{prof ? prof.headline : c.primaryRegulation}</p>
                    <span className="fc-card-go">See the {c.name} page<span aria-hidden="true"> &rarr;</span></span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      </section>

      <section className="atm-host fc-sec" aria-labelledby="fc-stacks">
        <Atmosphere variant="contour" />
        <div className="hm-in">
          <h2 id="fc-stacks" className="fc-h2 font-display">By stack</h2>
          <p className="fc-intro">Framework pages: the same {MODULE_COUNT} modules, framed for the conventions you ship with.</p>
          <ul className="fc-index hm-plate">
            {FRAMEWORK_PAGES.map((f) => (
              <li key={f.slug}>
                <Link href={`/for/${f.slug}`}>
                  <span className="fc-index-code" aria-hidden="true">/</span>
                  <span className="fc-index-name">{f.name}</span>
                  <span className="fc-index-reg">{f.note}</span>
                  <span className="fc-index-go" aria-hidden="true">&rarr;</span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <Journey />
      <BuiltWithYou teamLine="Your repository, your pull requests, your pace. Here is how any team gets involved." zoneNote="The CLI and the GitHub Action run when your pipeline runs, in whatever time zone you work." />
      <EnterpriseBand line="Rolling GateTest out across an organization? Enterprise is contact-based: org-wide scanning, signed reports and the compliance evidence pack, scoped with you." />

      <PaidPlans team="organisation" />

      <section className="atm-host fc-sec" aria-labelledby="fc-run">
        <Atmosphere variant="glow" />
        <div className="hm-in">
          <div className="hm-plate fc-close-plate">
            <h2 id="fc-run" className="fc-h2 font-display">Run a scan on your repo</h2>
            <p>
              <PaidOnly closed={<>Free preview scan, no signup. </>}>{tierPrice("quick")} Quick scan, no signup. </PaidOnly>{HOSTED_FULL_SCAN_MODULES} of {MODULE_COUNT} modules at the Full tier. AI auto-fix PR at Scan + Fix.
            </p>
            <div className="fc-acts">
              <ScanCta href="/scan" className="btn-cta hm-btn" label="Run a scan" />
              <BuyLink tier="full" label="Buy a Full Scan" className="btn-secondary hm-btn" />
              <Link href="/modules" className="btn-secondary hm-btn">All modules</Link>
            </div>
          </div>
        </div>
      </section>
    </main>
  );
}
