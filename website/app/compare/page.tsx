import type { Metadata } from "next";
import Link from "next/link";
import { contentMetadata, collectionPageSchema, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { ListVisual } from "../components/marketing/visuals";
import { Calculator } from "../components/cost-calculator/Calculator";

export const metadata: Metadata = contentMetadata({
  title: "GateTest vs SonarQube, Snyk, ESLint & more — comparisons",
  description:
    "Fair, sourced comparisons of GateTest against SonarQube, Snyk, ESLint, GitHub code scanning, DeepSource, Semgrep and CodeQL: what each does, where it leads, and when to use both.",
  path: "/compare",
  keywords: [
    "sonarqube alternative",
    "snyk alternative",
    "eslint alternative",
    "semgrep alternative",
    "codeql alternative",
    "deepsource alternative",
    "github code scanning alternative",
  ],
});

// Each tagline restates only what the vendor's own documentation says; the
// detail pages link the source beside every statement about the other tool.
const COMPARISONS: { slug: string; name: string; tagline: string }[] = [
  { slug: "sonarqube", name: "SonarQube", tagline: "A self-managed code analysis platform with quality gates." },
  { slug: "snyk", name: "Snyk", tagline: "A developer-security vendor. Its side of the page reads Not read." },
  { slug: "eslint", name: "ESLint", tagline: "A pluggable JavaScript linter that can fix some problems automatically." },
  { slug: "github-code-scanning", name: "GitHub code scanning", tagline: "A GitHub feature that analyses a repository and accepts SARIF from other tools." },
  { slug: "deepsource", name: "DeepSource", tagline: "A platform that shows bugs, security issues and anti-patterns, with Autofix." },
  { slug: "semgrep", name: "Semgrep", tagline: "A code scanning platform where you write rules, with Supply Chain and Secrets products." },
  { slug: "codeql", name: "CodeQL", tagline: "GitHub's code analysis engine: write a query to find variants of a vulnerability." },
];

export default function CompareIndexPage() {
  const items = COMPARISONS.map((c) => ({ name: `GateTest vs ${c.name}`, path: `/compare/${c.slug}` }));

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(collectionPageSchema({ name: "GateTest comparisons", description: "Fair, sourced comparisons of GateTest against SonarQube, Snyk, ESLint, GitHub code scanning, DeepSource, Semgrep and CodeQL.", path: "/compare", items })) }} /* gluecron:allow-static-scan — ld+json built from this page's constant data; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Compare" }]}
        hero={{
          badge: `${COMPARISONS.length} comparisons`,
          title: "Where GateTest fits next to the tools you already run.",
          lede: `Each page says where the other tool leads, where GateTest differs, and when to run both. Each statement about another tool links to its own documentation, and where we could not read it we say so.`,
          audience: "teams weighing GateTest against, or alongside, a scanner they already use.",
          secondary: { label: `See all ${TOTAL_MODULES} modules`, href: "/modules" },
          visual: (
            <ListVisual
              title="Compared"
              rows={COMPARISONS.slice(0, 7).map((c) => ({ label: "vs", note: c.name }))}
              caption="Detail pages below. The same fairness rule applies to each."
            />
          ),
        }}
        proof={false}
        features={{
          title: "The rules we hold ourselves to",
          items: [
            { title: "Sourced or removed", body: "A statement about another product stays only if we read it in that product's own documentation. The rest was removed." },
            { title: "Their strengths first", body: "Each page opens with where the other tool leads, because that is what a fair buyer needs to know." },
            { title: "Dated", body: "Each page shows the date it was last changed. If something is out of date, tell us and we correct it." },
          ],
        }}
        faq={[
          { q: "Why do some pages say Not read?", a: "If we could not read a vendor's documentation when we prepared the page, we do not guess what its product does. We say Not read and link where to look." },
          { q: "Should we run GateTest alongside these tools?", a: "Often yes, depending on what you already run. Each page says where the other tool leads and where to use both." },
        ]}
      >
        <Block title="Choose a comparison">
          <div className="mk-grid">
            {COMPARISONS.map((c) => (
              <Link key={c.slug} href={`/compare/${c.slug}`} className="mk-glass mk-card">
                <h3>GateTest vs {c.name}</h3>
                <p>{c.tagline}</p>
              </Link>
            ))}
          </div>
        </Block>
        <Block title="Cost and noise calculator" lede="Change the number of people who commit code. Nothing is sent anywhere; the sum runs in your browser.">
          <Calculator />
          <p className="mk-prose">
            Prices are public list prices, not quotes, each with its source and date. A plan we could not price at your team size says so instead of guessing. GateTest prices are the approved plan and are not live yet. The noise figure comes from our nightly precision run on pinned third-party repositories, published at /precision.
          </p>
        </Block>
      </MarketingPage>
    </>
  );
}
