import type { Metadata } from "next";
import Link from "next/link";
import { USE_CASES } from "./use-cases-catalog";
import { contentMetadata, collectionPageSchema, jsonLd } from "../lib/seo/schema";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { ListVisual } from "../components/marketing/visuals";

export const metadata: Metadata = contentMetadata({
  title: "Use cases — what you can gate with GateTest",
  description:
    "Concrete jobs GateTest does: block pull requests on security findings, add a CI/CD quality gate, auto-fix vulnerabilities with an AI PR, scan a monorepo, gate on risky dependencies, and surface findings in GitHub code scanning.",
  path: "/use-cases",
  keywords: [
    "block pr on security findings",
    "ci cd quality gate",
    "auto-fix vulnerabilities",
    "monorepo security scanning",
    "github code scanning sarif",
  ],
});

export default function UseCasesIndexPage() {
  const items = USE_CASES.map((u) => ({ name: u.title, path: `/use-cases/${u.slug}` }));

  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(collectionPageSchema({ name: "GateTest use cases", description: "Concrete jobs GateTest does in CI and at the pull request.", path: "/use-cases", items })) }} />
      <MarketingPage
        breadcrumbs={[{ name: "Home", path: "/" }, { name: "Use cases" }]}
        hero={{
          scene: "teams",
          badge: `${USE_CASES.length} jobs, each with the config`,
          title: "One gate between your code and main.",
          lede: "Block a pull request on a security finding, gate on risky dependencies, scan a monorepo, or send findings to GitHub code scanning. Each use case below ships with the config to wire it up.",
          audience: "engineering leads who want the merge decision made by a check, not by whoever happened to review.",
          secondary: { label: "How the scan works", href: "/how-it-works" },
          visual: (
            <ListVisual
              title="Jobs the gate does"
              rows={USE_CASES.slice(0, 6).map((u) => ({ label: "gate", note: u.title }))}
              caption="Each is a page below with the steps and a config you can copy."
            />
          ),
        }}
        features={{
          title: "Built around the merge decision",
          items: [
            { title: "Fails the job, not your day", body: "Error-severity findings exit non-zero and block the merge. Warnings are reported and never block unless you ask." },
            { title: "Says what it did not check", body: "A module that could not run reports not checked, with the reason. A silent pass is the bug we refuse to ship." },
            { title: "Runs where you already run CI", body: "The same command works in GitHub Actions, any other CI, a pre-push hook or your terminal." },
          ],
        }}
        faq={[
          { q: "Do I need the GitHub App to use these?", a: "No. Every use case here can run from the CLI in any CI. The GitHub App adds pull-request comments and commit statuses without writing a workflow." },
          { q: "Will a gate block my whole backlog on day one?", a: "No. A baseline snapshot of current findings can be committed so the gate fails only on new ones; the use cases explain how." },
        ]}
      >
        <Block title="Pick the job you need">
          <div className="mk-grid">
            {USE_CASES.map((u) => (
              <Link key={u.slug} href={`/use-cases/${u.slug}`} className="mk-glass mk-card">
                <h3>{u.title}</h3>
                <span className="mk-mono" style={{ color: "var(--ink-2)" }}>{u.intent}</span>
                <p>{u.shortDef.slice(0, 130)}{u.shortDef.length > 130 ? "…" : ""}</p>
              </Link>
            ))}
          </div>
        </Block>
      </MarketingPage>
    </>
  );
}
