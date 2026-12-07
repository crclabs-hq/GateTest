import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs Semgrep: where each one fits",
  description: "Semgrep is a rules-based code scanner you write rules for. GateTest is one gate of maintained checks that reports passed, found and not checked. Sourced, fair, and when to run both.",
  alternates: { canonical: "/compare/semgrep" },
  openGraph: {
    title: "GateTest vs Semgrep: where each one fits",
    description: "Semgrep is a rules-based code scanner you write rules for. GateTest is one gate of maintained checks that reports passed, found and not checked. Sourced, fair, and when to run both.",
    url: "/compare/semgrep",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about Semgrep below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  semgrep_docs: { label: "Semgrep documentation", url: "https://docs.semgrep.dev/" },
  semgrep_rule: { label: "Semgrep rule syntax", url: "https://docs.semgrep.dev/writing-rules/rule-syntax" },
};

const DATA: CompareData = {
  slug: "semgrep",
  name: "Semgrep",
  what: "a code scanning platform where you write rules to enforce your coding standards, with Supply Chain and Secrets products alongside.",
  // source: https://docs.semgrep.dev/
  whatSrc: SRC.semgrep_docs,
  leads: [
    // source: https://docs.semgrep.dev/writing-rules/rule-syntax
    { text: "Custom rules are the point: you can write a rule for a pattern only your codebase has, and the rule syntax includes an optional fix field for simple search-and-replace fixes.", src: SRC.semgrep_rule }, // claim-ok: quotes Semgrep docs on search-and-replace fix syntax
    // source: https://docs.semgrep.dev/
    { text: "Supply Chain scanning is listed with reachability analysis across 11 languages.", src: SRC.semgrep_docs },
    // source: https://docs.semgrep.dev/
    { text: "Secrets detection is listed as covering 630+ credential types.", src: SRC.semgrep_docs }
  ],
  rows: [
    // source (their side): https://docs.semgrep.dev/
    { topic: "How checks are defined", them: "Rules you write or import.", themSrc: SRC.semgrep_docs, us: `Maintained modules that ship with the engine: ${TOTAL_MODULES} of them.` },
    // source (their side): https://docs.semgrep.dev/writing-rules/rule-syntax
    { topic: "Automatic fixes", them: "A rule's optional fix field, described as simple search-and-replace.", themSrc: SRC.semgrep_rule, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." }, // claim-ok: quotes Semgrep docs on search-and-replace fix syntax
    // source (their side): https://docs.semgrep.dev/
    { topic: "Dependencies and secrets", them: "Supply Chain and Secrets products.", themSrc: SRC.semgrep_docs, us: "The Supply Chain and Secrets modules run in the same scan and the same report." }
  ],
  both: "Keep Semgrep for the rules specific to your team. Let GateTest run the maintained checks and make the merge decision, and read both on the same pull request. Neither needs the other to work.",
  faq: [
    { q: "Does GateTest run Semgrep rules I have already written?", a: "No. Custom rules specific to your codebase are what Semgrep is built for; GateTest ships maintained checks and leaves custom rules to your existing setup." },
    { q: "Which one reports what it could not check?", a: "GateTest reports each module as passed, found or not checked, and a check that could not run is never counted as a pass. For how Semgrep reports skipped work, read its documentation." },
    { q: "Can I try GateTest without changing my pipeline?", a: "Yes. Run the free scan on a public repository, or run the CLI locally. Your existing Semgrep setup stays untouched." }
  ],
};

export default function SemgrepComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="semgrep" />
    </ComparePage>
  );
}
