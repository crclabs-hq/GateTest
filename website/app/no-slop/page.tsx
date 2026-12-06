import type { Metadata } from "next";
import NoSlopCheckout from "./NoSlopCheckout";
import { siteUrl } from "@/app/lib/site-url";
import { NO_SLOP_GATE_CHECKS } from "@/app/lib/no-slop-gate-product";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { MarketingPage, Block } from "../components/marketing/MarketingPage";
import { CommandVisual } from "../components/marketing/visuals";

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
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "No-Slop Gate" }]}
      hero={{
        scene: "product",
        badge: "No-Slop Gate",
        title: "Stop the habits a reviewer would reject.",
        lede: "The No-Slop module reads your whole repository and the lines a pull request adds, and blocks stubs, fake successes and unfinished work before they merge.",
        audience: "teams merging AI-written code who want the review's repeat comments enforced by a check.",
        primary: { label: "How the key works", href: "#key" },
        secondary: { label: "What it checks", href: "#checks" },
        buy: { tier: "no-slop-gate", label: "Get the No-Slop Gate" },
        visual: (
          <CommandVisual
            title="No-Slop suite, on the lines a pull request adds"
            lines={[
              { kind: "p", text: STEPS[0][1] },
              { kind: "d", text: "Without a key the module reports: not checked. It never reports a pass it did not earn." },
            ]}
            caption="The command is the one shown under Where the key goes."
          />
        ),
      }}
      proof={{
        figures: [
          { value: NO_SLOP_GATE_CHECKS.length, label: "checks in the gate" },
          { value: "1", label: "key covers every repository in your org" },
          { value: "3", label: "answers: passed, found, not checked" },
        ],
      }}
      faq={[
        { q: "What happens without a key?", a: "The module reports not checked. It never reports a pass it did not earn, and it never errors the run." },
        { q: "Where does it run?", a: "In the CLI, the GitHub Action and the MCP server wherever the key is set. It is also included in every Full, Scan + Fix and Forensic scan and in Continuous." },
        { q: "Does one key cover several repositories?", a: "Yes. One key covers every repository under the same owner or organisation." },
      ]}
      closing={{ title: "Make the review's repeat comments a check.", body: "Read how the key works, then run the gate on the lines your next pull request adds.", primary: { label: "Where the key goes", href: "#key" }, secondary: { label: "All modules", href: "/modules" }, buy: { tier: "no-slop-gate", label: "Get the No-Slop Gate" } }}
    >
      <Block id="checks" title="One gate, in CI and in review">
        <div className="mk-glass mk-feat" data-cols="2">
          {NO_SLOP_GATE_CHECKS.map((check) => (
            <div key={check}><p style={{ color: "var(--ink)" }}>{check}</p></div>
          ))}
        </div>
      </Block>
      <Block id="key" title="Where the key goes" lede="The same key switches the gate on in all three places.">
        <div className="mk-glass mk-feat" data-cols="2" style={{ marginBottom: 32 }}>
          {STEPS.map(([label, line]) => (
            <div key={label}>
              <h3>{label}</h3>
              <p className="mk-mono" style={{ fontSize: 14, overflowWrap: "anywhere" }}>{line}</p>
            </div>
          ))}
        </div>
        <NoSlopCheckout />
      </Block>
    </MarketingPage>
  );
}
