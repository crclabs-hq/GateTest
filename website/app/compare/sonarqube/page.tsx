import type { Metadata } from "next";
import ComparisonReviewed from "@/app/components/ComparisonReviewed";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { ComparePage, type CompareData, type Source } from "../../components/marketing/ComparePage";

export const metadata: Metadata = withDefaultOgImage({
  title: "GateTest vs SonarQube: where each one fits",
  description: "SonarQube is a self-managed code analysis platform with quality gates. GateTest is a gate you can run from the CLI with a three-state report. Sourced, fair, and when to use both.",
  alternates: { canonical: "/compare/sonarqube" },
  openGraph: {
    title: "GateTest vs SonarQube: where each one fits",
    description: "SonarQube is a self-managed code analysis platform with quality gates. GateTest is a gate you can run from the CLI with a three-state report. Sourced, fair, and when to use both.",
    url: "/compare/sonarqube",
    siteName: "GateTest",
    type: "website",
  },
});

// Every statement about SonarQube below carries the vendor documentation URL it was read from
// (a // source: comment beside it, and a visible link on the page). A claim with no readable
// source is not on this page. Read 2026-11-24.
const SRC: Record<string, Source> = {
  sonar_docs: { label: "SonarQube Server documentation", url: "https://docs.sonarsource.com/sonarqube-server/" },
};

const DATA: CompareData = {
  slug: "sonarqube",
  name: "SonarQube",
  what: "a self-managed code analysis platform for automated code quality and security reviews (SonarQube Server), alongside SonarQube Cloud and SonarQube for IDE.",
  // source: https://docs.sonarsource.com/sonarqube-server/
  whatSrc: SRC.sonar_docs,
  leads: [
    // source: https://docs.sonarsource.com/sonarqube-server/
    { text: "Quality gates automatically block code with issues from reaching production, and the platform is established for that role.", src: SRC.sonar_docs },
    // source: https://docs.sonarsource.com/sonarqube-server/
    { text: "SonarQube Server is self-managed, so you choose where your code is analysed.", src: SRC.sonar_docs },
    // source: https://docs.sonarsource.com/sonarqube-server/
    { text: "SonarQube for IDE puts the analysis in your editor.", src: SRC.sonar_docs }
  ],
  rows: [
    // source (their side): https://docs.sonarsource.com/sonarqube-server/
    { topic: "Where it runs", them: "SonarQube Server you manage, SonarQube Cloud, or in the IDE.", themSrc: SRC.sonar_docs, us: "A CLI in your terminal or CI, and a free scan of a public repository in the browser. No server to run." },
    // source (their side): https://docs.sonarsource.com/sonarqube-server/
    { topic: "Merge decision", them: "Quality gates.", themSrc: SRC.sonar_docs, us: "Error-severity findings exit non-zero; the report states passed, found and not checked per module." },
    // source (their side): https://docs.sonarsource.com/sonarqube-server/
    { topic: "Breadth", them: "Code quality and security reviews.", themSrc: SRC.sonar_docs, us: `${TOTAL_MODULES} modules including supply chain, accessibility and AI-written-code checks.` }
  ],
  both: "Teams with SonarQube quality gates in place can keep them and add GateTest as a second opinion on security and supply chain at the pull request. Teams without one can start with GateTest's CLI and no server.",
  faq: [
    { q: "Do I need to host a server to use GateTest?", a: "No. The CLI runs where you run it, and the free scan runs in the browser on a public repository." },
    { q: "Can GateTest read my existing SonarQube setup?", a: "No. GateTest uses its own configuration and leaves your existing setup separate." }
  ],
};

export default function SonarqubeComparePage() {
  return (
    <ComparePage data={DATA}>
      <ComparisonReviewed slug="sonarqube" />
    </ComparePage>
  );
}
