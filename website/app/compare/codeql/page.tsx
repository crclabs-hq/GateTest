import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs CodeQL: where each one fits",
  description: "CodeQL is GitHub's code analysis engine that queries code as data. GateTest is one gate of maintained checks across categories. Sourced, fair, and how to use both.",
  alternates: { canonical: "/compare/codeql" },
  openGraph: {
    title: "GateTest vs CodeQL: where each one fits",
    description: "CodeQL is GitHub's code analysis engine that queries code as data. GateTest is one gate of maintained checks across categories. Sourced, fair, and how to use both.",
    url: "/compare/codeql",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about CodeQL below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  codeql_docs: { label: "CodeQL documentation", url: "https://codeql.github.com/docs/" },
  gh_cs: { label: "GitHub: about code scanning", url: "https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning" },
};

const DATA: CompareData = {
  slug: "codeql",
  name: "CodeQL",
  what: "the code analysis engine developed by GitHub to automate security checks, where you write a query to find all variants of a vulnerability.",
  // source: https://codeql.github.com/docs/
  whatSrc: SRC.codeql_docs,
  leads: [
    // source: https://codeql.github.com/docs/
    { text: "Queries treat code as data, so one query can find variants of a vulnerability once you have described it.", src: SRC.codeql_docs },
    // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { text: "It is the engine behind GitHub code scanning, so alerts appear natively in the repository.", src: SRC.gh_cs },
    // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { text: "GitHub Copilot Autofix suggests fixes for alerts from code scanning analysis.", src: SRC.gh_cs }
  ],
  rows: [
    // source (their side): https://codeql.github.com/docs/
    { topic: "How checks are defined", them: "Queries over your code, run through GitHub code scanning.", themSrc: SRC.codeql_docs, us: `Maintained modules that ship with the engine: ${TOTAL_MODULES} of them, covering supply chain, accessibility, security and runtime patterns.` },
    // source (their side): https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { topic: "Getting results into GitHub", them: "Native in code scanning.", themSrc: SRC.gh_cs, us: "SARIF output (the --sarif flag) can be uploaded to code scanning; see the SARIF use case." },
    // source (their side): https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { topic: "Fixes", them: "Copilot Autofix suggests fixes for code scanning alerts.", themSrc: SRC.gh_cs, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." }
  ],
  both: "Run CodeQL through code scanning for the deep queries GitHub maintains, and run GateTest for its maintained checks. Upload GateTest's SARIF to code scanning and both appear in the same Security tab.",
  faq: [
    { q: "Does GateTest use CodeQL?", a: "No. GateTest is its own engine. It can emit SARIF so its findings sit beside CodeQL's in GitHub code scanning." },
    { q: "Do I need GitHub to use GateTest?", a: "No. The CLI runs in your CI or terminal, and the engine is host-neutral." }
  ],
};

export default function CodeqlComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="codeql" />
    </ComparePage>
  );
}
