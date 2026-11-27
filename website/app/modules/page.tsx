import type { Metadata } from "next";
import Link from "next/link";
import { getModulesByCategory, getTotalModuleCount } from "../components/howitworks/module-slugs";
import { SITE_URL } from "@/app/lib/site-url";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { ListVisual } from "../components/marketing/visuals";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { moduleLabel, publicModuleName } from "@/app/lib/module-label";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

export const metadata: Metadata = withDefaultOgImage({
  title: `${getTotalModuleCount()} GateTest modules — one config, every QA check in 2026`,
  description: `Browse all ${getTotalModuleCount()} modules in the GateTest scan suite — security, IaC, accessibility, performance, AI-app safety, code quality, and more. One config, AI auto-fix PR included.`,
  alternates: { canonical: "/modules" },
  openGraph: {
    title: `${getTotalModuleCount()} GateTest modules — one config replaces 12 tools`,
    description: `Every QA check GateTest runs. Browse by category — security, IaC, accessibility, performance, code quality, more.`,
    url: "/modules",
    siteName: "GateTest",
    type: "website",
  },
});

const prettify = moduleLabel;

export default function ModulesIndexPage() {
  const categories = getModulesByCategory();
  const total = getTotalModuleCount();

  // CollectionPage structured data — surfaces all module pages to search engines
  const collectionJsonLd = {
    "@context": "https://schema.org",
    "@type": "CollectionPage",
    name: `GateTest modules — ${total} checks in one config`,
    url: `${SITE_URL}/modules`,
    hasPart: categories.flatMap((cat) =>
      cat.modules.map((mod) => ({
        "@type": "WebPage",
        // Never a literal — CLAUDE.md THE DOMAIN. This one survived the
        // .ai -> .io sweep and would publish a dead host in structured data
        // the moment NEXT_PUBLIC_BASE_URL moves again.
        url: `${SITE_URL}/modules/${mod.slug}`,
        name: prettify(mod.name),
        description: mod.description,
      }))
    ),
  };

  const live = categories.filter((c) => !c.comingSoon);
  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(collectionJsonLd) }} />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Modules" }]}
        hero={{
          scene: "platform",
          badge: `${total} modules`,
          title: <>{total} checks, one gate, one decision.</>,
          lede: "Security, supply chain, accessibility, performance, infrastructure and AI-written-code checks run in one scan and report in one place.",
          audience: "engineering and security leads who are tired of reading ten tools' dashboards to learn whether a change is safe to merge.",
          secondary: { label: "How the scan works", href: "/how-it-works" },
          buy: { tier: "full", label: "Buy a Full Scan" },
          visual: (
            <ListVisual
              title="Categories in the catalogue"
              rows={categories.slice(0, 7).map((c) => ({ label: String(c.modules.length), note: c.title }))}
              caption={<>Read from the engine&apos;s module registry. {categories.length} categories in all, listed below.</>}
            />
          ),
        }}
        features={{
          title: "What one catalogue replaces",
          lede: "Each module is a check you would otherwise wire up as its own tool, with its own config and its own report.",
          items: [
            { title: "One config", body: "A single .gatetest.json sets severity, ignores and suites for every module." },
            { title: "Three honest answers", body: "Every module reports passed, found or not checked. A check that could not run says so, and is never counted as a pass." },
            { title: "Findings grouped by cause", body: "Checks run in parallel and findings cluster by root cause, so one defect is one line in the report." },
          ],
        }}
        faq={[
          { q: "What is a module?", a: `A module is one check in the GateTest engine, for example SSRF tracing, secret detection or accessibility. There are ${total} in the registry; each has its own page here with what it catches and how to run it.` },
          { q: "Do all modules run in every scan?", a: "No. Each suite runs a subset: quick, standard, full and others. A module's page says which suites and tiers include it. Modules that need a live site or a CI runner report not checked when they cannot run." },
          { q: "Can I run a module on my own machine?", a: "Yes. Install the CLI with npm i -g @gatetest/cli and run the command shown on the module's page." },
        ]}
        closing={{ title: `${total} checks. One scan.`, body: "Run the free scan on a repository and see which modules found something, which passed and which could not be checked.", secondary: { label: "Compare to other tools", href: "/compare" } }}
      >
        <Block title="Browse the catalogue" lede="Open any module to see what it catches, an example finding and how to run it.">
          <ul className="mk-chips" aria-label="Contents">
            {categories.map((cat) => (
              <li key={cat.id}><a href={`#${cat.id}`}>{cat.title} <span>{cat.modules.length}</span></a></li>
            ))}
          </ul>
          <div style={{ display: "grid", gap: 56 }}>
            {categories.map((cat) => (
              <section key={cat.id} id={cat.id} style={{ scrollMarginTop: 96 }}>
                <h3 className="mk-sec-h" style={{ fontSize: "clamp(24px, 2.6vw, 34px)" }}>
                  {cat.title}
                  {cat.comingSoon && <span className="mk-badge" style={{ marginLeft: 14, verticalAlign: "middle" }}>Not available</span>}
                </h3>
                <p className="mk-sec-p" style={{ marginBottom: 20 }}>{cat.blurb}{cat.comingSoon ? ` ${cat.comingSoon.reason}` : ""}</p>
                <div className="mk-grid">
                  {cat.modules.map((mod) => (
                    <Link key={mod.slug} href={`/modules/${mod.slug}`} className="mk-glass mk-card">
                      {publicModuleName(mod.name) === mod.name && <span className="mk-mono">{mod.name}</span>}
                      <h3>{prettify(mod.name)}</h3>
                      <p>{mod.description.slice(0, 130)}{mod.description.length > 130 ? "\u2026" : ""}</p>
                    </Link>
                  ))}
                </div>
              </section>
            ))}
          </div>
          <p className="mk-src">{live.length} of {categories.length} categories are available; any other is marked Not available above.</p>
        </Block>
      </MarketingPage>
    </>
  );
}
