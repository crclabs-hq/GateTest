// Server Component on purpose (#679 item 5): /docs redirects here, and a
// crawler or `curl` following that redirect must find the install snippets
// — the CLI command, the Action YAML, the MCP config — in the FIRST HTML
// response, not only after client-side JS runs. Only the copy-to-clipboard
// button (components/CopyButton.tsx, the one shared copy control) needs the
// browser.

import Link from "next/link";
import { ACTION_USES, CLI_QUICK_COMMAND, distribution } from "@/app/lib/distribution";
// Version + module count come from the generated stats, never typed here.
// This demo line read "v1.59.0 — N modules" while the CLI printed v1.61.0.
import siteStats from "../data/site-stats.json";
import { REPO_SCAN_TIER_COUNT, SUBSCRIPTION_TIER_COUNT } from "@/app/lib/public-facts";
import { proof, SCAN_SECONDS, MEASURED_ON, TARGET_SHORT } from "../components/home/home-data";
import { CLI_QUICK_SUITE_MODULES } from "@/app/lib/public-facts";
import { defaultStats } from "../components/site/StatTiles";
import { Hero, Section, Card, Terminal } from "../components/v2";
import CopyButton from "../components/CopyButton";
import { BASELINE_INIT, CLI_PACKAGE, ciScanLine, npxCommand } from "@/app/lib/cli-invocation";

// The CI card used to pipe a curl installer from this product's own
// repository, which is private: every visitor got a 404 (onboarding audit,
// 2026-10-08). CI needs nothing but npm, so the card prints the baseline
// wizard and the CI line, the same strings the CLI prints.
const CLI_INSTALL_CMD = `npm install -g ${CLI_PACKAGE}`;
const SCAN_CMD = "gatetest scan --suite quick --diff";
const BASELINE_CMD = npxCommand(BASELINE_INIT);
const CI_CMD = ciScanLine({ suite: "standard" });

// The same recommended workflow as README.md's "GitHub Action — recommended
// for most users" section, comments included (#679 item 2): both optional
// pieces — the secret and the write scope — say what happens without them,
// on the lines they annotate, not only in prose underneath.
const ACTION_YAML = `name: GateTest Quality Gate
on: [push, pull_request]
jobs:
  gate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      # optional: without it, the PR summary comment and inline suggestions
      # are skipped (warning in the log) — the gate itself still runs and blocks
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - ${ACTION_USES}
        with:
          suite: full
          auto-fix: \${{ github.event_name == 'pull_request' }}
        env:
          # optional: without it, the gate still runs and blocks on findings —
          # only auto-fix and AI review are skipped
          ANTHROPIC_API_KEY: \${{ secrets.ANTHROPIC_API_KEY }}`;

// The website names no specific MCP client (tests/public-copy-vendor-neutral
// .test.js) — the generic mcpServers config block works with any of them.
const MCP_CONFIG = `{ "mcpServers": { "gatetest": { "command": "npx", "args": ["-y", "@gatetest/mcp-server"] } } }`;

const CATCHES = [
  { title: "Money in floats", desc: "parseFloat() on billing amounts — sub-cent drift becomes fraud at scale. Finds it across JS + Python with safe-harbour for decimal.js / big.js.", tag: "moneyFloat" },
  { title: "Secrets + rotation age", desc: "Credentials older than 90 days flagged as error. Git-history dated, not guessed. Catches the ones that outlived the breach.", tag: "secrets" },
  { title: "Race conditions", desc: "findOne → create with no transaction or ON CONFLICT guard. The duplicate-insert bug you hit only in prod under load.", tag: "raceCondition" },
  { title: "Async-iteration bugs", desc: "forEach(async ...) — errors swallowed, events processed out of order. Also catches .filter(async) returning Promise-truthy nonsense.", tag: "asyncIteration" },
  { title: "CI supply-chain", desc: "Unpinned GitHub Actions + write-scope GITHUB_TOKEN + ${{ github.event }} shell injection. The attack chain that hits unattended CI.", tag: "ciSecurity" },
  { title: "N+1 queries", desc: "Database calls inside map/forEach/for loops across Prisma, TypeORM, Sequelize, Mongoose, Drizzle. Understands Promise.all batching.", tag: "nPlusOne" },
  { title: "Circular imports", desc: "Tarjan SCC across your full import graph. Finds the cycle that reproduces randomly depending on module-cache warmth.", tag: "importCycle" },
  { title: "Session security", desc: "httpOnly:false, secure:false, placeholder secrets. Turns XSS into session takeover. Django / Express / FastAPI all covered.", tag: "cookieSecurity" },
  { title: "Error swallowing", desc: "Empty catch blocks, .catch(noop), fire-and-forget .save() with no await. Failure becomes invisible success.", tag: "errorSwallow" },
  { title: "SSRF vectors", desc: "User input flowing into fetch() without hostname validation. Taint-tracks across assignments — not just inline calls.", tag: "ssrf" },
  { title: "ReDoS patterns", desc: "Nested quantifiers, overlapping alternation, user-controlled regex construction. Catastrophic backtracking before it hits prod.", tag: "redos" },
  { title: "Cron expression bugs", desc: "Invalid field ranges, impossible dates (Feb 30), typo aliases (@weely). The silent-failure class nobody checks.", tag: "cronExpression" },
];

// The hero terminal is a RECORDED run, not an illustration: the quick suite on
// OWASP NodeGoat at a pinned commit, written by scripts/generate-home-proof.js
// into data/home-proof.json with its engine version and date. Anyone can repeat
// it (REPRODUCE_LINES on the home page). It was invented output stamped with an
// unreleased version until 2026-11-21.
const SHOWN = proof.findings;
const TERMINAL_LINES: { t: string; text: string }[] = [
  { t: "cmd",  text: `$ ${CLI_QUICK_COMMAND} --offline` },
  { t: "info", text: `  GateTest v${proof.engineVersion} — ${proof.scan.checks} checks, ${proof.scan.files} files (${TARGET_SHORT} @ ${proof.target.commit})` },
  { t: "sep",  text: "" },
  ...SHOWN.flatMap((f) => [
    { t: "err", text: `  ERR  ${f.module} › ${f.file}:${f.line}` },
    { t: "dim", text: `       ${f.title.replace(/`/g, "")}` },
  ]),
  { t: "sep",  text: "" },
  { t: "sum",  text: `  ${proof.scan.passed} passed · ${proof.scan.found} with findings · ${proof.scan.notChecked} not checked · ${proof.scan.blockingLine} · ${SCAN_SECONDS} s` },
];

// Severity is carried by the word ([PASS], [FAIL], ERR, WARN) and by weight,
// never by a warm or green hue (design law). The accent marks a pass only.
const T_STYLE: Record<string, { color?: string; fontWeight?: number }> = {
  cmd:  { color: "var(--v2-fg)", fontWeight: 600 },
  info: { color: "var(--v2-muted)" },
  pass: { color: "var(--v2-accent)" },
  fail: { color: "var(--v2-fg)", fontWeight: 600 },
  err:  { color: "var(--v2-fg)", fontWeight: 600 },
  warn: { color: "var(--v2-fg)" },
  dim:  {}, // .term-body's own dimmed default colour
  sum:  { color: "var(--v2-fg)", fontWeight: 600 },
};

const CMD_ROW = "rounded-[var(--v2-radius-sm)] bg-[var(--v2-bg-alt)] text-[var(--v2-fg)] border border-[var(--v2-line-strong)] px-4 py-3 font-mono text-xs flex items-center justify-between gap-3";

export default function DevelopersPage() {
  const modules = siteStats.modules.total;
  // The default tiles carry a green-module count last measured long ago and a
  // typed speed. This page shows the recorded run's own figures instead.
  const stats = [
    ...defaultStats().slice(0, 2),
    { value: String(CLI_QUICK_SUITE_MODULES), label: "modules in the CLI quick suite" },
    { value: `${SCAN_SECONDS} s`, label: `quick suite on ${proof.scan.files} files`, note: `median of ${proof.scan.durationRuns} runs · recorded ${MEASURED_ON}` },
  ];
  return (
    <main>
      <Section wrap={false}>
        <div className="v2-wrap">
          <Hero
            kicker={`${modules} modules · ${REPO_SCAN_TIER_COUNT} scan tiers · ${SUBSCRIPTION_TIER_COUNT} subscriptions`}
            title={<>The QA gate your CI is missing.</>}
            lede="GateTest catches the bug patterns that slip through code review — race conditions, money stored in floats, secrets past rotation, async-iteration footguns, CI supply-chain vectors. One gate. Real findings. Auto-fix PRs on the fix tiers."
            actions={
              <>
                <Link href="/scan/preview" className="v2-btn v2-btn-primary">Free preview scan</Link>
                <Link href="/github/setup" className="v2-btn">Install on GitHub</Link>
              </>
            }
          >
            <div className="mt-10 max-w-2xl">
              <Terminal label="recorded run" status={<span style={{ color: "var(--v2-fg)", fontWeight: 600 }}>{proof.scan.blocking} blocking</span>}>
                {TERMINAL_LINES.map((l, i) =>
                  l.t === "sep" ? <div key={i} className="h-2" /> : (
                    <div key={i} style={{ ...T_STYLE[l.t], whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{l.text}</div>
                  )
                )}
              </Terminal>
              <p className="mt-3 v2-kicker">
                A recorded run, not a mock-up: the quick suite on {TARGET_SHORT} at {proof.target.commit}, GateTest v{proof.engineVersion},
                recorded {MEASURED_ON}; {SHOWN.length} of its findings shown. Repeat it with the commands on the home page.
              </p>
            </div>
          </Hero>
        </div>
      </Section>

      <Section tight>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-x-8 gap-y-10">
          {stats.map((s) => (
            <div key={s.label} className="v2-stat">
              <div className="v2-stat-value v2-mono">{s.value}</div>
              <div className="v2-stat-label">{s.label}</div>
              {s.note && <div className="v2-stat-source v2-kicker">{s.note}</div>}
            </div>
          ))}
        </div>
      </Section>

      <Section>
        <div className="v2-kicker mb-3">what it catches</div>
        <h2 className="v2-h2 max-w-2xl">The patterns code review misses because they&apos;re invisible in a diff.</h2>
        <div className="mt-10 grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
          {CATCHES.map((c) => (
            <Card key={c.tag}>
              <div className="flex items-center gap-2 mb-3">
                <span className="font-semibold text-sm text-[var(--v2-fg)]">{c.title}</span>
                <span className="ml-auto v2-mono text-2xs text-[var(--v2-accent)]">{c.tag}</span>
              </div>
              <p className="text-xs text-[var(--v2-muted)] leading-relaxed">{c.desc}</p>
            </Card>
          ))}
        </div>
        <p className="mt-6 v2-kicker">
          + {modules - CATCHES.length} more modules across security, CI/CD, TypeScript, async patterns, and runtime correctness.
        </p>
      </Section>

      <Section>
        <div className="v2-kicker mb-3">10 seconds, no signup</div>
        <h2 className="v2-h2 mb-10">Try it on your own repo</h2>
        <div className="grid gap-6 lg:grid-cols-2">
          <Card className="space-y-5">
            <div>
              <p className="text-sm text-[var(--v2-muted)] mb-3">
                Public repos: paste your GitHub URL into the free preview scan.
              </p>
              <Link href="/scan/preview" className="v2-btn v2-btn-primary">Open free preview</Link>
            </div>
            <div className="border-t border-[var(--v2-line)] pt-5">
              <p className="text-sm text-[var(--v2-muted)] mb-3">
                Any repo (public or private): install the CLI once, then scan locally.
              </p>
              <div className="space-y-2">
                <div className={CMD_ROW}>
                  <span className="break-all"><span className="text-[var(--v2-muted)]">$ </span>{CLI_INSTALL_CMD}</span>
                  <CopyButton text={CLI_INSTALL_CMD} label="install command" variant="label" />
                </div>
                <div className={CMD_ROW}>
                  <span className="break-all"><span className="text-[var(--v2-muted)]">$ </span>{SCAN_CMD}</span>
                  <CopyButton text={SCAN_CMD} label="scan command" variant="label" />
                </div>
              </div>
              <p className="mt-2 v2-kicker">
                Requires Node 20+. Your code stays on your machine. Anonymous module counts are sent unless GATETEST_NO_TELEMETRY=1.
              </p>
            </div>
          </Card>

          <Card className="space-y-5">
            <span className="v2-kicker">add to CI: baseline first, then the gate</span>
            <p className="text-sm text-[var(--v2-muted)]">
              Capture today&apos;s findings so the gate only fails on new ones, commit{" "}
              <code className="v2-mono text-xs">.gatetest/baseline.json</code>, then run the CI line in any pipeline. No install step: npm is enough.
            </p>
            <div className="space-y-2">
              <div className={CMD_ROW} style={{ alignItems: "flex-start" }}>
                <span className="break-all"><span className="text-[var(--v2-muted)]">$ </span>{BASELINE_CMD}</span>
                <CopyButton text={BASELINE_CMD} label="baseline command" variant="label" />
              </div>
              <div className={CMD_ROW} style={{ alignItems: "flex-start" }}>
                <span className="break-all"><span className="text-[var(--v2-muted)]">$ </span>{CI_CMD}</span>
                <CopyButton text={CI_CMD} label="CI command" variant="label" />
              </div>
            </div>
            <p className="v2-kicker">
              Report-only until a date, then strict:{" "}
              <Link href="/docs/baseline" className="text-[var(--v2-accent)] hover:underline">baseline docs</Link>.
            </p>
          </Card>
        </div>
      </Section>

      <Section>
        <div className="v2-kicker mb-3">copy-paste — the same files README.md ships, comments included</div>
        <h2 className="v2-h2 mb-10">{distribution.actionPublic ? "The exact CI workflow, and the MCP config" : "The MCP config"}</h2>
        <div className="grid gap-6 lg:grid-cols-2">
          {/* The Action's repository is private until distribution.actionPublic:
              until then `uses:` fails on every runner, so the card hides. */}
          {distribution.actionPublic && (
          <Card className="space-y-4">
            <p className="text-sm text-[var(--v2-muted)]">
              The composite Action, recommended for most users. Both optional
              pieces say what happens without them, on the line each is on.
            </p>
            <Terminal
              label=".github/workflows/gatetest.yml"
              status={<CopyButton text={ACTION_YAML} label="workflow YAML" variant="label" />}
            >
              <code>{ACTION_YAML}</code>
            </Terminal>
          </Card>
          )}

          <Card className="space-y-4">
            <p className="text-sm text-[var(--v2-muted)]">
              Give your AI client the scanner, test runner and fix verifier as
              tools — free, runs on your machine and your own keys.
            </p>
            <div className={CMD_ROW} style={{ alignItems: "flex-start" }}>
              <span className="break-all">{MCP_CONFIG}</span>
              <CopyButton text={MCP_CONFIG} label="MCP config" variant="label" />
            </div>
            <p className="v2-kicker">
              Full tool list and the exact config line for your specific
              client: <Link href="/mcp" className="text-[var(--v2-accent)] hover:underline">/mcp</Link>.
            </p>
          </Card>
        </div>
      </Section>

      <Section>
        <Card className="flex flex-col sm:flex-row items-start sm:items-center gap-6">
          <div className="flex-1">
            <h3 className="font-semibold text-[var(--v2-fg)] mb-1">Private repos — install the GitHub App</h3>
            <p className="text-sm text-[var(--v2-muted)]">
              Checks every push and pull request, with results as commit statuses and PR comments. It starts in advisory mode: nothing blocks until you set mode: strict.
            </p>
          </div>
          <Link href="/github/setup" className="v2-btn shrink-0 whitespace-nowrap">Install GitHub App</Link>
        </Card>
        <p className="text-center mt-12">
          <Link href="/precision" className="inline-flex min-h-6 items-center text-sm text-[var(--v2-accent)] hover:underline">
            Measured on real repositories — see the precision numbers →
          </Link>
        </p>
      </Section>
    </main>
  );
}
