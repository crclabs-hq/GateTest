import type { Metadata } from "next";
import Link from "next/link";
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
    "Block stubs, fake passes, dead wires, swallowed errors, arbitrary CSS, slop gradients, filler copy, and banned lines across every repo with one org key.",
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

const DETECTOR_GROUPS: Array<{ title: string; scope: string; body: string }> = [
  { title: "Stubs & fake successes", scope: "Runtime & test integrity", body: "Catches empty handlers, hardcoded pass returns, skipped assertions, mocked-out checks, and synthetic no-op paths that turn CI green while leaving core product logic unimplemented or unverified against real inputs." },
  { title: "Dead wires & unfinished markers", scope: "Wiring & completeness", body: "Blocks disconnected buttons, unreferenced event handlers, dead navigation targets, placeholder routes, and leftover unfinished-work or deferred-fix marker comments before half-finished code lands on your default branch." },
  { title: "Swallowed errors & silent catches", scope: "Fail-closed reliability", body: "Flags empty catch blocks, ignored promise rejections, suppressed non-zero exit codes, and catch-and-return-clean patterns that hide real production failures from logs, operators, and automated regression suites." },
  { title: "Arbitrary CSS, slop gradients & emoji icons", scope: "Design-system discipline", body: "Enforces token-backed UI engineering by flagging arbitrary pixel literals, unapproved decorative gradients, hardcoded color values, and raw emoji stand-ins where real accessible vector icons and design tokens belong." },
  { title: "Filler copy & missing UI states", scope: "Production UX craft", body: "Detects placeholder lorem text, generic AI marketing filler, unbacked claims, and interactive data views shipped without explicit loading, empty, permission-denied, or error recovery states." },
  { title: "Unexplained deps & banned-line gate", scope: "Diff-scoped governance", body: "Flags unexplained newly introduced packages and enforces a deterministic pre-merge banned-line gate strictly on added pull-request lines so legacy files stay untouched while new regressions are stopped immediately." },
];

const WORKFLOW_PILLARS: Array<{ title: string; body: string; href: string; cta: string }> = [
  { title: "PR-diff enforcement without weakening tests", body: "With --diff, the gate inspects added lines on every pull request and refuses to pass when a patch deletes assertions, weakens test expectations, broadens ignore pragmas, or loosens lint and type rules to manufacture a green check.", href: "/precision", cta: "See precision governance" },
  { title: "Same rules across CLI, Action, and MCP", body: "Developers run the exact same proprietary No-Slop checks locally in the CLI, inside AI coding clients via the GateTest MCP server, and in automated GitHub Actions review—eliminating policy drift between local edits and CI.", href: "/modules", cta: "Browse all modules" },
  { title: "Three-state honesty & org-scale rollout", body: "Without a valid organisation key, the module outputs NOT CHECKED instead of faking a pass. Pair the No-Slop Gate with HMAC-SHA256 signed JSON reports and offline enterprise runners across every repository in your organisation.", href: "/enterprise", cta: "Explore Enterprise" },
];

export default function NoSlopPage() {
  return (
    <MarketingPage
      breadcrumbs={[{ name: "Home", path: "/" }, { name: "No-Slop Gate" }]}
      hero={{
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
        { q: "How does diff-only enforcement handle existing legacy code?", a: "Pass --diff in CI or locally so the banned-line gate and new slop checks block only added pull-request lines, letting teams enforce strict standards immediately without a backlog freeze." },
        { q: "Can an AI coding agent bypass the gate by weakening tests or adding ignores?", a: "No. GateTest pairs the No-Slop Gate with fake-fix and swallowed-error detection so deleting assertions, widening ignore pragmas, or returning synthetic passes fails review." },
        { q: "Does the No-Slop Gate upload our proprietary source code?", a: "No. In the CLI, self-hosted CI runners, and local MCP server, the detector analyzes files locally inside your infrastructure and writes structured JSON or SARIF results on disk." },
      ]}
      closing={{ title: "Make the review's repeat comments a check.", body: "Read how the key works, then run the gate on the lines your next pull request adds.", primary: { label: "Where the key goes", href: "#key" }, secondary: { label: "All modules", href: "/modules" }, buy: { tier: "no-slop-gate", label: "Get the No-Slop Gate" } }}
    >
      <Block id="checks" title="Detector architecture: every check in the gate" lede="Built for engineering teams merging high-velocity AI-assisted pull requests who want deterministic pre-merge enforcement across code, UI tokens, and dependencies.">
        <div className="mk-glass mk-feat" data-cols="2" style={{ marginBottom: 28 }}>
          {NO_SLOP_GATE_CHECKS.map((check) => <div key={check}><p style={{ color: "var(--ink)" }}>{check}</p></div>)}
        </div>
        <div className="mk-glass mk-feat" data-cols="3">
          {DETECTOR_GROUPS.map((g) => <div key={g.title}><span className="mk-mono" style={{ color: "var(--sky)", fontSize: 13 }}>{g.scope}</span><h3>{g.title}</h3><p>{g.body}</p></div>)}
        </div>
      </Block>
      <Block title="Enforce review standards across CLI, Action, MCP, and PR review" lede="Keep every review rule deterministic—never weaken tests, silence errors, or ship unchecked stubs.">
        <div className="mk-glass mk-feat" data-cols="3">
          {WORKFLOW_PILLARS.map((item) => <div key={item.title}><h3>{item.title}</h3><p>{item.body}</p><Link href={item.href} className="mk-more">{item.cta}</Link></div>)}
        </div>
        <p className="mk-prose" style={{ marginTop: 20 }}>Want to test the deterministic engine on real code before rolling it out across your organisation? Run a free public repository scan in the <Link href="/playground">Playground</Link>, review how rules earn blocking standing on <Link href="/precision">Precision</Link>, inspect tamper-evident <Link href="/product/signed-reports">signed verification reports</Link>, or explore offline <Link href="/packs">Audit Packs</Link> for zero-egress compliance gates.</p>
      </Block>
      <Block id="key" title="Where the key goes" lede="The same key switches the gate on in all three places.">
        <div className="mk-glass mk-feat" data-cols="2" style={{ marginBottom: 32 }}>
          {STEPS.map(([label, line]) => <div key={label}><h3>{label}</h3><p className="mk-mono" style={{ fontSize: 14, overflowWrap: "anywhere" }}>{line}</p></div>)}
        </div>
        <NoSlopCheckout />
      </Block>
    </MarketingPage>
  );
}
