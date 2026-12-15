import Link from "next/link";
import { Section } from "../../components/v2";
import { TOTAL_MODULES, HOSTED_FULL_SCAN_MODULES } from "@/app/lib/module-count";
import { FREE_SCAN_MODULES, CLI_QUICK_SUITE_MODULES } from "@/app/lib/public-facts";
import { npxCommand } from "@/app/lib/cli-invocation";

export const PLAYGROUND_FAQ = [
  { q: "What runs in the free browser repository scan?", a: "The Playground runs GateTest's live free hosted suite—Syntax validation, Secrets, Code Quality, and Dependencies—directly on any public GitHub repository URL. You receive streamed per-module verdicts, top findings with file and line locations, and a verifiable share link with no account required." },
  { q: "What do PASSED, BLOCKED, and NOT CHECKED mean?", a: "GateTest enforces three-state honesty. PASSED means every check in a module ran and found no blocking defect. BLOCKED means a proven blocking issue was detected. NOT CHECKED means a file, parser, or check did not run and is disclosed explicitly rather than counted as clean." },
  { q: "How do I scan private repositories without uploading source code?", a: "Install the proprietary GateTest CLI locally or inside your own CI runner and run gatetest --offline. Local CLI, self-hosted CI, and local MCP server runs execute deterministically inside your network perimeter with zero source egress." },
  { q: "How does the free scan compare to the full engine and audit packs?", a: "The browser Playground runs the fast public subset so teams can inspect real findings immediately. Deeper security and taint analysis, CI workflow checks, the No-Slop Gate, compliance evidence filing, and signed provenance reports run in the local CLI, hosted Full and Forensic scans, or offline Audit Packs." },
  { q: "Are Playground results stored permanently?", a: "No. Unauthenticated Playground results are encoded into a server-signed permalink that expires automatically after the share window. To keep scan history or automate pull-request gates, save the scan to an account or run the CLI in CI." },
];

const FREE_MODULES = [
  { title: "Syntax validation", body: "Parses repository source files to catch syntax errors and malformed modules before builds or deployments fail. Any file that cannot be parsed is recorded explicitly as NOT CHECKED." },
  { title: "Secrets", body: "Scans repository trees for hardcoded credentials, exposed API tokens, private keys, and accidental secret leaks using deterministic static detection." },
  { title: "Code Quality", body: "Inspects source maintainability, structural defects, dead branches, and risky code patterns across scanned files so engineering reviews stay focused on real bugs." },
  { title: "Dependencies", body: "Checks package manifests and dependency metadata for risky, outdated, or misconfigured third-party packages before changes merge." },
];
const HONESTY = [
  { state: "PASSED", body: "Every mapped rule executed against parsed source files and recorded zero blocking findings. A pass is never fabricated when coverage is incomplete." },
  { state: "BLOCKED", body: "At least one proven rule matched a blocking defect and reported exact file and line coordinates so engineers can fix the root cause immediately." },
  { state: "NOT CHECKED", body: "When a file hits size limits, fails to parse, or falls outside the free suite, GateTest names it explicitly as NOT CHECKED so silence never masquerades as safety." },
];
const ESCALATION = [
  { title: "Zero-Egress Local CLI", body: `Run the ${CLI_QUICK_SUITE_MODULES}-module quick suite or full ${TOTAL_MODULES}-module engine locally with ${npxCommand("--offline")}. Deeper security, injection, and CI checks stay inside your perimeter.`, href: "/developers", cta: "CLI documentation" },
  { title: "MCP Server & No-Slop Gate", body: "Connect GateTest's MCP server directly to your AI coding client so generated diffs are verified against real static checks and the No-Slop Gate before a pull request ever opens.", href: "/no-slop", cta: "Explore No-Slop Gate" },
  { title: "Offline Audit Packs & Org Scale", body: `Expand beyond the ${FREE_SCAN_MODULES}-module free suite to the ${HOSTED_FULL_SCAN_MODULES}-module Full Scan repository suite, offline domain Audit Packs, and HMAC-signed OWASP/CIS evidence packs.`, href: "/enterprise", cta: "Enterprise deployment" },
];
const LINKS = [
  ["/modules", "All modules"], ["/packs", "Offline Audit Packs"], ["/enterprise", "Enterprise"],
  ["/wp", "WordPress gate"], ["/web", "Live website audit"], ["/product/signed-reports", "Signed reports"], ["/no-slop", "No-Slop Gate"],
] as const;

export function PlaygroundShowcase() {
  return (
    <Section>
      <div className="max-w-5xl mx-auto space-y-12">
        <div className="space-y-4">
          <p className="text-xs font-mono uppercase tracking-widest text-muted">Live static verification engine</p>
          <h2 className="font-display text-2xl sm:text-3xl font-bold text-foreground">What the free repository scan checks</h2>
          <p className="text-sm text-muted max-w-3xl leading-relaxed">Every Playground run executes the {FREE_SCAN_MODULES} live modules of the free hosted suite from GateTest&apos;s {TOTAL_MODULES}-module proprietary engine on real GitHub trees—no canned fixtures and no hidden skips. Deeper security, CI workflow, and No-Slop checks are unlocked in the local CLI, Full Scan, and offline Audit Packs.</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2">
            {FREE_MODULES.map((c) => <div key={c.title} className="v2-card p-6 space-y-2"><h3 className="text-base font-semibold text-foreground">{c.title}</h3><p className="text-sm text-muted leading-relaxed">{c.body}</p></div>)}
          </div>
        </div>
        <div className="space-y-4">
          <h2 className="font-display text-2xl sm:text-3xl font-bold text-foreground">Three-state honesty: PASSED, BLOCKED, NOT CHECKED</h2>
          <p className="text-sm text-muted max-w-3xl leading-relaxed">Traditional scanners collapse unparsed files, skipped modules, and partial timeouts into a green badge. GateTest reports three explicit states on every run and discloses partial coverage whenever a file cap applies.</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
            {HONESTY.map((h) => <div key={h.state} className="rounded-xl border border-border section-alt p-6 space-y-2"><p className="text-xs font-mono font-bold tracking-wider text-foreground">{h.state}</p><p className="text-sm text-muted leading-relaxed">{h.body}</p></div>)}
          </div>
        </div>
        <div className="space-y-4">
          <h2 className="font-display text-2xl sm:text-3xl font-bold text-foreground">Move from browser preview to zero-egress CLI, MCP, and CI</h2>
          <p className="text-sm text-muted max-w-3xl leading-relaxed">Start with a public repository here, then run the exact same deterministic engine on private codebases inside your workstation, CI pipeline, or air-gapped network with signed verification reports.</p>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-2">
            {ESCALATION.map((e) => <div key={e.title} className="v2-card p-6 flex flex-col justify-between gap-4"><div className="space-y-2"><h3 className="text-base font-semibold text-foreground">{e.title}</h3><p className="text-sm text-muted leading-relaxed">{e.body}</p></div><Link href={e.href} className="inline-flex min-h-11 items-center text-sm font-medium text-accent hover:underline transition-colors">{e.cta} →</Link></div>)}
          </div>
          <div role="region" aria-label="Explore GateTest surfaces" className="flex flex-wrap gap-3 pt-2">
            {LINKS.map(([href, label]) => <Link key={href} href={href} className="inline-flex min-h-11 items-center px-4 rounded-full border border-border section-alt text-xs font-mono text-foreground-secondary hover:text-foreground transition-colors">{label}</Link>)}
          </div>
        </div>
        <div className="space-y-4">
          <h2 className="font-display text-2xl sm:text-3xl font-bold text-foreground">Playground &amp; free scan FAQ</h2>
          <dl className="rounded-2xl border border-border section-alt divide-y divide-border px-6">
            {PLAYGROUND_FAQ.map((item) => <div key={item.q} className="grid gap-3 py-5 lg:grid-cols-3"><dt className="text-sm sm:text-base font-semibold text-foreground">{item.q}</dt><dd className="text-sm text-muted leading-relaxed lg:col-span-2">{item.a}</dd></div>)}
          </dl>
        </div>
      </div>
    </Section>
  );
}
