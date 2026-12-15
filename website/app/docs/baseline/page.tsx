import type { Metadata } from "next";
import Link from "next/link";
import { Hero, Section, Callout } from "../../components/v2";
import CommandBlock from "../../components/site/CommandBlock";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, contentMetadata, faqSchema, jsonLd } from "../../lib/seo/schema";
import { BASELINE_INIT, REPORT_ONLY_GRACE_DAYS, ciScanLine, npxCommand } from "@/app/lib/cli-invocation";

/**
 * Baseline → report-only until <date> → strict: how a gate is turned on over
 * an existing codebase (docs/onboarding-audit/05-synthesis.md §2 and §7 PR 8).
 * Every command comes from app/lib/cli-invocation.js. Honest scope: the CLI
 * reads `.gatetest/baseline.json` and `reportOnlyUntil`; the GitHub App uses
 * `mode: strict` and attributes findings to changed lines.
 */

export const metadata: Metadata = contentMetadata({
  title: "Baseline, report-only and strict mode | GateTest docs",
  description: "Adopt GateTest on an existing codebase: capture a baseline snapshot, report without blocking until a UTC date, then fail CI only on new findings.",
  path: "/docs/baseline",
  keywords: ["gatetest baseline", "ci diff gating", "report-only mode", "legacy code debt", "static analysis adoption"],
});

const BASELINE = npxCommand(BASELINE_INIT);
const CONFIG_SNIPPET = `{\n  "reportOnlyUntil": "YYYY-MM-DD"\n}`;
const STRICT_SNIPPET = `{\n  "mode": "strict"\n}`;
const H2 = "v2-h2 !text-2xl mb-3";

const DOORS: { what: string; cli: string; app: string }[] = [
  { what: ".gatetest/baseline.json", cli: "Read. Findings in it never block.", app: "Not read yet. Findings in files the pull request did not touch are labelled pre-existing and never fail its check." },
  { what: "reportOnlyUntil", cli: "Read. Before the date the run reports and passes; from the date it enforces.", app: "Not read. The App starts in advisory mode instead." },
  { what: "\"mode\": \"strict\"", cli: "Not used. The CLI enforces unless it is in report-only.", app: "Read. Advisory until it is set; then error findings in the change fail the check." },
];

const ADOPTION_PRINCIPLES: { title: string; body: string }[] = [
  { title: "Per-file count budgets prevent regression hiding", body: "Each baseline entry records the exact finding count per rule and file path. If a legacy file had one baselined finding and a pull request introduces a second instance of the same rule, the CI gate blocks immediately on the delta while leaving the pre-existing count intact." },
  { title: "Continuous debt burn-down without rewriting history", body: "Whenever a team fixes grandfathered issues during normal feature work, re-running the baseline wizard shrinks .gatetest/baseline.json deterministically. Commit the smaller snapshot in the same pull request so resolved debt can never quietly return." },
  { title: "Three-state honesty applies to baselines too", body: "Files that fail to parse, exceed size limits, or lack a grammar are never silently grandfathered into PASSED. They stay listed under NOT CHECKED in both terminal summaries and signed JSON reports so reviewers see exact coverage." },
];

const BASELINE_FAQ: { q: string; a: string }[] = [
  { q: "How is a baseline different from .gatetestignore?", a: "A baseline records temporary pre-existing findings in .gatetest/baseline.json so CI blocks only newly introduced regressions while keeping legacy debt visible in every report. Use .gatetestignore only when your team has deliberately judged a specific finding or path safe long term." },
  { q: "What happens when someone fixes a baselined issue?", a: "The finding disappears from the scan report immediately. Re-run the baseline wizard after debt-cleanup sprints to lower the committed snapshot count so the fixed class of issue cannot re-enter that file." },
  { q: "How does reportOnlyUntil handle time zones and single-run overrides?", a: "Dates in reportOnlyUntil are evaluated as UTC calendar days, and enforcement begins on the configured date itself. Pass --strict on the CLI to enforce immediately for a single verification run without editing .gatetest.json." },
  { q: "Why does the GitHub App use mode: strict instead of reading baseline.json?", a: "The GitHub App inspects changed lines in each pull request and labels untouched files as pre-existing automatically. It starts in advisory mode until you set mode to strict in .gatetest.json, at which point blocking errors inside the diff fail the check." },
  { q: "Can an unparsed or skipped file be hidden by a baseline?", a: "No. GateTest enforces three-state honesty: any file that fails to parse or cannot be analysed is recorded as NOT CHECKED and surfaced in reports rather than treated as baselined or passed." },
];

export default function BaselineDocs() {
  const schema = [
    breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Docs", path: "/docs" }, { name: "Baseline" }]),
    faqSchema(BASELINE_FAQ),
  ];
  return (
    <main>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(schema) }} /* gluecron:allow-static-scan — ld+json built from constant literals; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />

      <Section wrap={false}>
        <div className="v2-wrap">
          <Hero
            kicker="Docs · Baseline"
            title={<>Baseline, report-only, strict</>}
            lede={<>Turning a gate on over an existing codebase in three stages: grandfather what is there today, report without blocking until a date you choose, then enforce on new findings only.</>}
          />
        </div>
      </Section>

      <Section tight wrap={false}>
        <div className="v2-wrap-narrow">
          <section className="mb-12" aria-labelledby="stage-baseline">
            <h2 id="stage-baseline" className={H2}>1. Capture a baseline</h2>
            <p className="mb-4 text-muted">
              Run the wizard from the repository root. It scans, writes every current finding to{" "}
              <code className="font-mono text-sm">.gatetest/baseline.json</code>, and prints a count per module, a{" "}
              <code className="font-mono text-sm">.gatetest.json</code> snippet and the CI line below.
            </p>
            <CommandBlock command={BASELINE} label="baseline command" />
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
              <li>Baselined findings stay <strong>visible</strong> in every report. They are left out of the gate decision, not hidden.</li>
              <li>The count is kept per file, so a new problem cannot hide behind an old one: a second empty catch in a file that had one baselined blocks again.</li>
              <li>Fix a baselined finding and it is gone for good. Run the wizard again after paying down debt to refresh the snapshot, or delete <code className="font-mono text-xs">.gatetest/baseline.json</code> to see everything again.</li>
            </ul>
          </section>

          <section className="mb-12" aria-labelledby="stage-report-only">
            <h2 id="stage-report-only" className={H2}>2. Report only, until a date</h2>
            <p className="mb-4 text-muted">
              The wizard prints this snippet with a date {REPORT_ONLY_GRACE_DAYS} days out. Before that date a run reports what it found and passes; from that date it enforces, with no second change to remember.
            </p>
            <CommandBlock command={CONFIG_SNIPPET} label=".gatetest.json snippet" prompt={false} />
            <p className="mt-4 text-sm leading-relaxed text-muted">
              Dates are UTC calendar days, and the date itself already enforces. The same switch is a flag:{" "}
              <code className="font-mono text-xs">--report-only-until YYYY-MM-DD</code>.{" "}
              <code className="font-mono text-xs">--strict</code> overrides it on a single run.
            </p>
          </section>

          <section className="mb-12" aria-labelledby="stage-strict">
            <h2 id="stage-strict" className={H2}>3. Enforce on new findings</h2>
            <p className="mb-4 text-muted">
              Commit the baseline file and the snippet, then add this line to your CI job. Once the date has passed, it fails the job only on findings that are not in the baseline.
            </p>
            <CommandBlock command={ciScanLine({ suite: "standard" })} label="CI command" />
            <p className="mb-4 mt-6 text-muted">
              The GitHub App has its own switch. It posts an advisory check until <code className="font-mono text-sm">.gatetest.json</code> says:
            </p>
            <CommandBlock command={STRICT_SNIPPET} label="strict mode snippet" prompt={false} />
          </section>

          <section className="mb-12" aria-labelledby="which-door">
            <h2 id="which-door" className={H2}>Which switch each door reads</h2>
            <div className="mb-4 overflow-x-auto">
              <table className="v2-table">
                <caption className="sr-only">How the CLI and the GitHub App treat each baseline switch</caption>
                <thead><tr><th scope="col">Switch</th><th scope="col">CLI and CI line</th><th scope="col">GitHub App</th></tr></thead>
                <tbody>
                  {DOORS.map((d) => (
                    <tr key={d.what}>
                      <th scope="row" className="v2-mono text-xs font-normal">{d.what}</th>
                      <td>{d.cli}</td>
                      <td>{d.app}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Callout>
              Neither switch hides a finding. Everything baselined, held back or pre-existing is still listed in the report and the pull request comment, with its reason.
            </Callout>
          </section>

          <section className="mb-12" aria-labelledby="diff-gating-adoption">
            <h2 id="diff-gating-adoption" className={H2}>CI diff gating and zero-debt adoption</h2>
            <p className="mb-4 text-muted">
              Legacy repositories rarely benefit from an all-or-nothing freeze. Combining a committed baseline snapshot with pull-request diff gating stops new vulnerabilities, swallowed errors, and fake fixes on day one while giving engineering teams a predictable schedule to pay down pre-existing backlog items.
            </p>
            <dl className="space-y-4">
              {ADOPTION_PRINCIPLES.map((item) => (
                <div key={item.title} className="rounded-xl border border-border bg-surface p-4">
                  <dt className="font-semibold text-foreground text-sm mb-1">{item.title}</dt>
                  <dd className="text-sm leading-relaxed text-muted">{item.body}</dd>
                </div>
              ))}
            </dl>
          </section>

          <section className="mb-12" aria-labelledby="baseline-faq">
            <h2 id="baseline-faq" className={H2}>Frequently asked questions</h2>
            <dl className="space-y-4">
              {BASELINE_FAQ.map((f) => (
                <div key={f.q} className="rounded-xl border border-border bg-surface p-4">
                  <dt className="font-semibold text-foreground text-sm mb-1">{f.q}</dt>
                  <dd className="text-sm leading-relaxed text-muted">{f.a}</dd>
                </div>
              ))}
            </dl>
          </section>

          <p className="text-sm text-muted">
            Suppressing a single false positive is a different tool:{" "}
            <Link href="/docs/configuration" className="text-accent hover:underline">configuration and suppression</Link>.
            New here? Start with the <Link href="/quickstart" className="text-accent hover:underline">quickstart</Link>, inspect{" "}
            <Link href="/no-slop" className="text-accent hover:underline">No-Slop diff gating</Link>, or read{" "}
            <Link href="/precision" className="text-accent hover:underline">published rule precision</Link>.
          </p>
        </div>
      </Section>
    </main>
  );
}
