import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { FREE_SCAN_LABEL } from "@/app/components/ScanCta";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs Snyk: where each one fits",
  description: "A fair comparison of GateTest and Snyk. We state only what we can source: Snyk's documentation could not be read when this page was prepared, so Snyk's side reads Not read.",
  alternates: { canonical: "/compare/snyk" },
  openGraph: {
    title: "GateTest vs Snyk: where each one fits",
    description: "A fair comparison of GateTest and Snyk. We state only what we can source: Snyk's documentation could not be read when this page was prepared, so Snyk's side reads Not read.",
    url: "/compare/snyk",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about Snyk below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  snyk_docs: { label: "Snyk documentation", url: "https://docs.snyk.io/" },
};

const DATA: CompareData = {
  slug: "snyk",
  name: "Snyk",
  what: "a developer-security vendor. Its documentation could not be read when this page was prepared, so this page makes no claim about what its products cover.",
  // source: https://docs.snyk.io/
  whatSrc: SRC.snyk_docs,
  leads: [

  ],
  rows: [
    // source (their side): https://docs.snyk.io/
    { topic: "What it covers", them: "Not read. See its documentation for the current product list.", themSrc: SRC.snyk_docs, us: `${TOTAL_MODULES} modules in one gate: security, supply chain, accessibility, performance and more.` },
    // source (their side): https://docs.snyk.io/
    { topic: "Automatic fixes", them: "Not read.", themSrc: SRC.snyk_docs, us: "Fix tiers: a model writes a patch for a located finding, the gate re-runs on it and a regression test is added." },
    // source (their side): https://docs.snyk.io/
    { topic: "Reporting what did not run", them: "Not read.", themSrc: SRC.snyk_docs, us: "Every module is passed, found or not checked, and a check that could not run is never counted as a pass." }
  ],
  both: `Many teams run a dependency or code scanner already. Run GateTest on the same repository, read both reports, and keep whichever tells you something the other does not. Start with the ${FREE_SCAN_LABEL} button.`,
  faq: [
    { q: "Why does Snyk's column say Not read?", a: "We only publish claims about another product that we can source from its own documentation. We could not read Snyk's when this page was prepared, so we say so instead of guessing. The date at the bottom of the page is when it was last changed." },
    { q: "Can I run GateTest next to Snyk?", a: "Yes. They are independent and do not share configuration." }
  ],
};

export default function SnykComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="snyk" />
    </ComparePage>
  );
}
