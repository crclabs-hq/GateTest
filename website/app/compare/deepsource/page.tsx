import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs DeepSource: where each one fits",
  description: "DeepSource shows bugs, security issues and anti-patterns and offers Autofix. GateTest is one gate with a three-state report and published precision. Sourced and fair.",
  alternates: { canonical: "/compare/deepsource" },
  openGraph: {
    title: "GateTest vs DeepSource: where each one fits",
    description: "DeepSource shows bugs, security issues and anti-patterns and offers Autofix. GateTest is one gate with a three-state report and published precision. Sourced and fair.",
    url: "/compare/deepsource",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about DeepSource below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  ds_docs: { label: "DeepSource documentation", url: "https://docs.deepsource.com/" },
};

const DATA: CompareData = {
  slug: "deepsource",
  name: "DeepSource",
  what: "a platform that shows bugs, security issues and anti-patterns in your code, with Autofix and comments on pull requests.",
  // source: https://docs.deepsource.com/
  whatSrc: SRC.ds_docs,
  leads: [
    // source: https://docs.deepsource.com/
    { text: "Autofix is a core feature: issues can be fixed manually or with Autofix.", src: SRC.ds_docs },
    // source: https://docs.deepsource.com/
    { text: "Results arrive as comments directly on your pull request.", src: SRC.ds_docs }
  ],
  rows: [
    // source (their side): https://docs.deepsource.com/
    { topic: "Where results appear", them: "Comments on the pull request.", themSrc: SRC.ds_docs, us: "A pull request comment and commit status through the GitHub App, a terminal report, or SARIF." },
    // source (their side): https://docs.deepsource.com/
    { topic: "Automatic fixes", them: "Autofix.", themSrc: SRC.ds_docs, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." },
    // source (their side): https://docs.deepsource.com/
    { topic: "Reporting what did not run", them: "See its documentation.", themSrc: SRC.ds_docs, us: "Every module is passed, found or not checked; a check that could not run is never counted as a pass." }
  ],
  both: "If DeepSource already comments on your pull requests, GateTest can run beside it as the gate that decides the merge, with its own report. Read the two side by side on one repository before choosing.",
  faq: [
    { q: "Can I run both on the same pull request?", a: "Yes. They are independent, and each posts its own result." },
    { q: "How is GateTest's precision measured?", a: "Against third-party repositories we did not write, with the numbers published at /precision, including the poor ones." }
  ],
};

export default function DeepsourceComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="deepsource" />
    </ComparePage>
  );
}
