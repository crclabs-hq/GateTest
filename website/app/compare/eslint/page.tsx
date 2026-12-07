import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs ESLint: where each one fits",
  description: "ESLint is a pluggable JavaScript linter. GateTest is a merge gate of maintained checks across security, supply chain and quality. They work together; here is how.",
  alternates: { canonical: "/compare/eslint" },
  openGraph: {
    title: "GateTest vs ESLint: where each one fits",
    description: "ESLint is a pluggable JavaScript linter. GateTest is a merge gate of maintained checks across security, supply chain and quality. They work together; here is how.",
    url: "/compare/eslint",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about ESLint below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  eslint_cli: { label: "ESLint command line", url: "https://eslint.org/docs/latest/use/command-line-interface" },
  eslint_docs: { label: "ESLint documentation", url: "https://eslint.org/docs/latest/" },
};

const DATA: CompareData = {
  slug: "eslint",
  name: "ESLint",
  what: "a pluggable JavaScript linter that can fix some problems automatically.",
  // source: https://eslint.org/docs/latest/
  whatSrc: SRC.eslint_docs,
  leads: [
    // source: https://eslint.org/docs/latest/use/command-line-interface
    { text: "The --fix option tries to fix as many issues as possible in place; its documentation notes that not all problems are fixable.", src: SRC.eslint_cli },
    // source: https://eslint.org/docs/latest/use/command-line-interface
    { text: "It is pluggable, so teams add the plugins and parsers their code needs, for example a TypeScript parser.", src: SRC.eslint_cli },
    // source: https://eslint.org/docs/latest/
    { text: "It is the right tool for style and per-file correctness while you type and at commit time.", src: SRC.eslint_docs }
  ],
  rows: [
    // source (their side): https://eslint.org/docs/latest/
    { topic: "Scope", them: "JavaScript linting, extended by plugins.", themSrc: SRC.eslint_docs, us: "A repository-wide gate: code, dependencies, infrastructure files and more, in one scan." },
    // source (their side): https://eslint.org/docs/latest/use/command-line-interface
    { topic: "Automatic fixes", them: "The --fix option for fixable problems.", themSrc: SRC.eslint_cli, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." },
    // source (their side): https://eslint.org/docs/latest/use/command-line-interface
    { topic: "Merge decision", them: "Exit status from lint results.", themSrc: SRC.eslint_cli, us: "Error-severity findings exit non-zero and block the merge; not checked is reported, never passed." }
  ],
  both: "Keep ESLint in your editor and pre-commit hook for style and correctness. Add GateTest at the pull request for the security, dependency and infrastructure checks a linter is not built to make.",
  faq: [
    { q: "Do I have to remove ESLint?", a: "No. GateTest does not replace your lint rules, and the two do not conflict." },
    { q: "Does GateTest lint my code style?", a: "Style is ESLint's job. GateTest focuses on defects that decide whether a change is safe to merge." }
  ],
};

export default function EslintComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="eslint" />
    </ComparePage>
  );
}
