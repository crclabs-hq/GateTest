import type { Metadata } from "next";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import NoSlopCheckout from "./NoSlopCheckout";
import { siteUrl } from "@/app/lib/site-url";
import { NO_SLOP_GATE_CHECKS } from "@/app/lib/no-slop-gate-product";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

export const metadata: Metadata = withDefaultOgImage({
  alternates: { canonical: siteUrl("/no-slop") },
  title: "GateTest No-Slop Gate",
  description:
    "Stubs, fake successes, dead wires, unfinished-work markers, arbitrary CSS values, slop gradients, emoji icons, filler copy, missing states and unexplained dependencies, plus a pre-merge banned-line gate. One key covers every repo in your org.",
  openGraph: {
    title: "GateTest No-Slop Gate",
    description: "The No-Slop module and the pre-merge banned-line gate, switched on by one org key.",
    url: "/no-slop",
  },
});

const STEPS: Array<[string, string]> = [
  ["CLI", "GATETEST_API_KEY=<your key> npx -p @gatetest/cli gatetest --suite no-slop --diff"],
  ["GitHub Action", "Store the key as a repository secret named GATETEST_API_KEY and pass it to the GateTest step as an environment variable."],
  ["MCP server", "Set GATETEST_API_KEY in the environment of the GateTest MCP server entry."],
];

export default function NoSlopPage() {
  return (
    <main>
      <PageHero
        eyebrow="No-Slop Gate"
        title={<>Stop the habits a reviewer would reject</>}
        lede={<>
          The No-Slop module reads your whole repository and the lines a pull request adds. One key switches it on
          wherever GateTest runs, for every repo in your org. It is also included in every Full, Scan + Fix and
          Forensic scan and in Continuous.
        </>}
      >
        <NoSlopCheckout />
      </PageHero>

      <Section eyebrow="What it checks" title="One gate, in CI and in review">
        <ul className="grid gap-3 sm:grid-cols-2 text-sm text-[var(--foreground-secondary)]">
          {NO_SLOP_GATE_CHECKS.map((check) => (
            <li key={check} className="flex items-start gap-2">
              <span aria-hidden className="text-[var(--accent)]">&#10003;</span>
              <span>{check}</span>
            </li>
          ))}
        </ul>
        <p className="text-xs text-[var(--muted)] mt-4 max-w-2xl">
          Without a key the module reports <strong>not checked</strong>. It never reports a pass it did not earn.
        </p>
      </Section>

      <Section eyebrow="Use your key" title="Where the key goes" alt>
        <dl className="grid gap-4 max-w-3xl">
          {STEPS.map(([label, line]) => (
            <div key={label}>
              <dt className="text-sm font-semibold">{label}</dt>
              <dd className="mt-1 text-sm font-mono text-[var(--foreground-secondary)] break-words">{line}</dd>
            </div>
          ))}
        </dl>
      </Section>
    </main>
  );
}
