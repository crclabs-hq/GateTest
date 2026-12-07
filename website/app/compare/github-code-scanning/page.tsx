import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs GitHub code scanning: where each one fits",
  description: "GitHub code scanning analyses a repository for vulnerabilities and accepts SARIF from other tools. GateTest is one gate of maintained checks that can feed it. Sourced and fair.",
  alternates: { canonical: "/compare/github-code-scanning" },
  openGraph: {
    title: "GateTest vs GitHub code scanning: where each one fits",
    description: "GitHub code scanning analyses a repository for vulnerabilities and accepts SARIF from other tools. GateTest is one gate of maintained checks that can feed it. Sourced and fair.",
    url: "/compare/github-code-scanning",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about GitHub code scanning below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  gh_cs: { label: "GitHub: about code scanning", url: "https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning" },
};

const DATA: CompareData = {
  slug: "github-code-scanning",
  name: "GitHub code scanning",
  what: "a GitHub feature that analyzes the code in a repository to find security vulnerabilities and coding errors.",
  // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
  whatSrc: SRC.gh_cs,
  leads: [
    // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { text: "It is built into GitHub, so alerts, pull request annotations and the Security tab need no extra service.", src: SRC.gh_cs },
    // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { text: "It is interoperable with third-party code scanning tools that output SARIF, so it can hold results from several tools.", src: SRC.gh_cs },
    // source: https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { text: "GitHub Copilot Autofix suggests fixes for alerts from code scanning analysis.", src: SRC.gh_cs }
  ],
  rows: [
    // source (their side): https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { topic: "What it is", them: "A GitHub feature that runs analysis (CodeQL is its engine) and collects SARIF.", themSrc: SRC.gh_cs, us: "A standalone engine and CLI that also emits SARIF." },
    // source (their side): https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { topic: "Private repositories", them: "Needs a GitHub Code Security license, per its documentation.", themSrc: SRC.gh_cs, us: "The CLI is MIT-licensed and runs in your own CI, on any repository you can read." },
    // source (their side): https://docs.github.com/en/code-security/code-scanning/introduction-to-code-scanning/about-code-scanning
    { topic: "Fixes", them: "Copilot Autofix suggests fixes for code scanning alerts.", themSrc: SRC.gh_cs, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." }
  ],
  both: "The two fit together. Run GateTest in CI with --sarif and upload the result to code scanning, so every finding shows up on the pull request next to the ones GitHub produces.",
  faq: [
    { q: "Can GateTest findings appear in GitHub code scanning?", a: "Yes. GateTest writes SARIF with the --sarif flag, and code scanning accepts SARIF from third-party tools." },
    { q: "Is GateTest a replacement for code scanning?", a: "It can be a second source of findings or a replacement, depending on what you need. Code scanning is the place to read results; GateTest is one of the tools that can produce them." }
  ],
};

export default function GithubCodeScanningComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="github-code-scanning" />
    </ComparePage>
  );
}
