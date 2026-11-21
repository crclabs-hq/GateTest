import type { Metadata } from "next";
import Link from "next/link";
import { Hero, Section, Callout } from "../../components/v2";
import { BASELINE_INIT, ciScanLine, npxCommand } from "@/app/lib/cli-invocation";

export const metadata: Metadata = {
  title: "Configuration & suppression — GateTest",
  description:
    "Silence a false positive without weakening the gate: .gatetestignore syntax, baseline mode, auto-softening, gatetest --noise, and .gatetest.json options.",
  alternates: { canonical: "/docs/configuration" },
};

const ignoreExample = `# One rule from one module
secrets:generic-api-key

# A whole module
deadCode

# A rule everywhere it fires, whichever module raised it
*:trailing-whitespace

# Scope a suppression to a path
secrets:generic-api-key@tests/fixtures/**

# Skip a path entirely
vendor/**`;

const noiseExample = `$ gatetest --noise

  GateTest — module noise report
  (learned from this repo's scan history: .gatetest/memory.json)

  module                fires          dismissed  status
  ──────────────────────────────────────────────────────
  hardcodedUrl          100% (63/63)   38         softened (x0.5)
  moneyFloat            84%  (53/63)   38         softened (x0.5)
  lint                  100% (63/63)   0          high-fire`;

const baselineExample = `# Snapshot every current finding, then commit the file
${npxCommand(BASELINE_INIT)}
git add .gatetest/baseline.json && git commit -m "chore: baseline GateTest"

# From now on the gate blocks only on findings that aren't in it
${ciScanLine({ suite: "full" })}`;

// Config files and terminal output stay dark panels (globals.css .term) —
// that is what the user sees in their own terminal.
const CODE = "term text-sm overflow-x-auto p-4";
const H2 = "v2-h2 !text-2xl mb-3";

export default function ConfigurationDocs() {
  return (
    <main>
      <Section wrap={false}>
        <div className="v2-wrap">
          <Hero
            kicker="Docs · Configuration"
            title={<>Configuration &amp; suppression</>}
            lede={<>
              Every scanner gets something wrong eventually. The question is whether
              you can tell it so without turning the gate off. Each control below
              narrows what <em>blocks</em> &mdash; none of them hide a finding from
              you.
            </>}
          />
        </div>
      </Section>

      <Section tight wrap={false}>
        <div className="v2-wrap-narrow">
        {/* .gatetestignore */}
        <section className="mb-12">
          <h2 className={H2}>
            <code className="font-mono text-xl">.gatetestignore</code>
          </h2>
          <p className="text-muted mb-4">
            A file at your repo root. One rule per line;{" "}
            <code className="font-mono text-sm">#</code> comments and blank lines
            are ignored. Module and rule names are matched case-insensitively.
          </p>
          <pre className={`${CODE} mb-4`}>
            <code className="font-mono">{ignoreExample}</code>
          </pre>
          <div className="overflow-x-auto mb-4">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Form</th>
                  <th>Suppresses</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="v2-mono text-xs">module:rule</td>
                  <td>one rule in one module</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">module:* or module</td>
                  <td>an entire module</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">*:rule</td>
                  <td>that rule across all modules</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">taint:sink:redirect</td>
                  <td>a rule whose id has colons, as the report prints it (or with the module in front)</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">module:rule@glob</td>
                  <td>that rule, only in matching files</td>
                </tr>
                <tr>
                  <td className="v2-mono text-xs">path/glob/**</td>
                  <td>any finding whose file matches</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p className="text-muted text-sm leading-relaxed mb-4">
            Write a rule exactly as the report prints it; add the file and line
            (<code className="font-mono text-xs">module:rule:path:line</code>) to silence
            that one finding only. A bare module line is the only whole-module
            form, and a rule id is matched whole, never as the start of a longer
            one. A line that cannot be
            read, names a module that does not exist, or matched no finding in the
            run is never silent: it is printed in the console and listed in the JSON
            report under <code className="font-mono text-xs">ignoreFile.notApplied</code>{" "}
            with its line number and why it had no effect.
          </p>
          <p className="text-muted text-sm leading-relaxed">
            Globs use <code className="font-mono text-xs">*</code> (any run within
            a path segment), <code className="font-mono text-xs">**</code> (any
            run, crossing <code className="font-mono text-xs">/</code>) and{" "}
            <code className="font-mono text-xs">?</code> (one character).
          </p>
          <p className="text-muted text-sm leading-relaxed mt-4">
            Inline markers from other tools are honoured on trusted scans, on the
            finding&apos;s line or the comment-only line above it:{" "}
            <code className="font-mono text-xs">gitleaks:allow</code> and{" "}
            <code className="font-mono text-xs">gluecron:allow-secret</code> (secret
            detectors), <code className="font-mono text-xs">nosec</code>,{" "}
            <code className="font-mono text-xs">nosemgrep</code> and{" "}
            <code className="font-mono text-xs">gluecron:allow-static-scan</code> (static
            security rules), <code className="font-mono text-xs">selfcheck-ignore</code>{" "}
            (the rule named, else secret and security rules) and{" "}
            <code className="font-mono text-xs">NOSONAR</code> (every rule on the line).
            A live credential is never suppressed by a marker, and an untrusted scan
            honours none and says how many it saw.
          </p>
          <div className="mt-4">
            <Callout>
              <strong className="text-[var(--v2-fg)]">Suppressed is not hidden.</strong>{" "}
              A suppressed finding is removed from the gate decision and from every
              failure count, but still reported in a{" "}
              <code className="font-mono text-xs">suppressedChecks</code> list. The
              distinction matters: &ldquo;we don&apos;t block on this&rdquo; is a
              decision you can revisit, &ldquo;we pretend it isn&apos;t
              there&rdquo; isn&apos;t.
            </Callout>
          </div>
          <div className="mt-3">
            <Callout>
              A <strong className="text-[var(--v2-fg)]">path-scoped</strong> entry like{" "}
              <code className="font-mono text-xs">vendor/**</code> says
              &ldquo;this isn&apos;t our code,&rdquo; so it says nothing about
              whether a module is accurate. Only module-scoped entries feed the
              auto-softening below &mdash; excluding a fixture directory should not
              teach the engine to distrust a module that was right.
            </Callout>
          </div>
        </section>

        {/* --noise */}
        <section className="mb-12">
          <h2 className={H2}>
            Find the noise: <code className="font-mono text-xl">gatetest --noise</code>
          </h2>
          <p className="text-muted mb-4">
            Ranks modules by how often they fire against how often you dismiss
            them, learned from this repo&apos;s own scan history, and prints the
            exact ignore line to copy.
          </p>
          <pre className={CODE}>
            <code className="font-mono">{noiseExample}</code>
          </pre>
        </section>

        {/* Auto-softening */}
        <section className="mb-12">
          <h2 className={H2}>Auto-softening</h2>
          <p className="text-muted leading-relaxed">
            A module you keep dismissing stops blocking the gate on its own. It
            takes repeated dismissals at a high fire-rate &mdash; never a single
            one &mdash; so a module that is occasionally wrong keeps its teeth
            while one that is reliably wrong for <em>your</em> codebase loses
            them. Softened modules still report; they just stop failing the
            build. <code className="font-mono text-sm">--noise</code> shows which
            ones are in that state.
          </p>
        </section>

        {/* Baseline */}
        <section className="mb-12">
          <h2 className={H2}>
            Onboarding an existing repo: baseline mode
          </h2>
          <p className="text-muted mb-4">
            Point any scanner at a mature codebase and the first run is a backlog
            you didn&apos;t write. Baseline mode grandfathers everything that
            exists today, so the gate only ever fails on <strong>new</strong>{" "}
            findings.
          </p>
          <pre className={`${CODE} mb-4`}>
            <code className="font-mono">{baselineExample}</code>
          </pre>
          <p className="text-muted text-sm leading-relaxed">
            The count is tracked per file, so you can&apos;t sneak a new problem
            in behind an old one &mdash; add a second empty catch to a file that
            already had one baselined and the gate blocks again. Refresh by running{" "}
            <code className="font-mono text-xs">gatetest {BASELINE_INIT}</code> again after
            paying down debt, or delete{" "}
            <code className="font-mono text-xs">.gatetest/baseline.json</code> to
            see everything again. More in the{" "}
            <Link href="/quickstart" className="text-accent hover:underline">
              quickstart
            </Link>
            . The wizard also prints a per-module count, a{" "}
            <code className="font-mono text-xs">.gatetest.json</code> snippet
            and the CI line; the whole path, from report-only to strict, is on{" "}
            <Link href="/docs/baseline" className="text-accent hover:underline">
              baseline and strict mode
            </Link>
            .
          </p>
        </section>

        {/* PR gate */}
        <section className="mb-12">
          <h2 className={H2}>
            What fails a pull request
          </h2>
          <p className="text-muted mb-4">
            The check GateTest posts on a commit is decided by three questions,
            in this order. A finding has to answer yes to all of them to turn
            the check red.
          </p>
          <ol className="list-decimal pl-6 text-muted text-sm leading-relaxed space-y-2 mb-4">
            <li>
              <strong>Is it error severity and confident?</strong> Every finding
              carries a confidence score. The same pattern inside a docstring, a
              test fixture, a block comment or a string literal is scored down
              and shown as <em>held back</em> &mdash; visible in the comment,
              never enforced. Warnings never fail a check, whatever their count.
            </li>
            <li>
              <strong>Is it in code this change touched?</strong> When the event
              carried a base commit, findings are attributed to the diff.
              A blocking finding in a file the pull request never touched is
              counted and labelled <em>pre-existing</em>, and does not fail the
              check for the person who did not write it. With no base to compare
              against (a first push, a force-push) the whole repository is
              enforced and the comment says so.
            </li>
            <li>
              <strong>Is the repo in strict mode?</strong> Fresh installs run in
              advisory mode: the check stays green and the comment says what
              strict mode would have done. Set{" "}
              <code className="font-mono text-xs">{'{ "mode": "strict" }'}</code>{" "}
              in <code className="font-mono text-xs">.gatetest.json</code> to
              enforce.
            </li>
          </ol>
          <p className="text-muted text-sm leading-relaxed">
            A scan that did not complete is reported as an error in every mode
            &mdash; that is a GateTest problem, and it is never shown as a green
            tick. Findings you dismiss with{" "}
            <code className="font-mono text-xs">.gatetestignore</code> are out of
            the decision entirely, and cross-module duplicates of the same line
            count once.
          </p>
        </section>

        {/* .gatetest.json */}
        <section className="mb-12">
          <h2 className={H2}>
            <code className="font-mono text-xl">.gatetest.json</code>
          </h2>
          <p className="text-muted mb-4">
            Project-wide options: which suite runs, per-module configuration, and
            severity overrides. Scaffold one with{" "}
            <code className="font-mono text-sm">gatetest --init</code> rather than
            writing it from scratch &mdash; the generated file reflects the
            options your installed version actually supports.
          </p>
          <p className="text-muted text-sm leading-relaxed">
            Three flags worth knowing while you triage:{" "}
            <code className="font-mono text-xs">--report-only</code> surfaces
            everything without failing the build,{" "}
            <code className="font-mono text-xs">--strict</code> forces enforcement
            back on when you&apos;re ready, and{" "}
            <code className="font-mono text-xs">
              --report-only-until &lt;YYYY-MM-DD&gt;
            </code>{" "}
            is the time-boxed version of the first &mdash; advisory up to that
            UTC date, then automatically ignored, so enforcement turns on by
            itself with no flag to remember to remove. Leaving a gate
            permanently in report-only is how teams end up with a scanner
            nobody reads; a dated window fixes that without anyone having to
            come back to flip it.
          </p>
        </section>

        {/* Choosing */}
        <section className="mb-12">
          <h2 className={H2}>Which one should I use?</h2>
          <div className="overflow-x-auto">
            <table className="v2-table">
              <thead>
                <tr>
                  <th>Situation</th>
                  <th>Reach for</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>This finding is simply wrong here</td>
                  <td className="v2-mono text-xs">.gatetestignore</td>
                </tr>
                <tr>
                  <td>Turning it on over years of existing code</td>
                  <td className="v2-mono text-xs">gatetest {BASELINE_INIT}</td>
                </tr>
                <tr>
                  <td>A whole module is wrong for our stack</td>
                  <td className="v2-mono text-xs">
                    .gatetestignore (module) or a severity override
                  </td>
                </tr>
                <tr>
                  <td>I want to see everything before deciding</td>
                  <td className="v2-mono text-xs">--report-only, then --noise</td>
                </tr>
                <tr>
                  <td>Onboarding CI, want enforcement to turn on by itself</td>
                  <td className="v2-mono text-xs">--report-only-until &lt;date&gt;</td>
                </tr>
              </tbody>
            </table>
          </div>
        </section>

        <Callout>
          Still fighting a false positive? That&apos;s a GateTest bug, not your
          problem to work around forever &mdash; tell us which module and rule at{" "}
          <a className="text-[var(--v2-accent)] hover:underline" href="mailto:support@gatetest.io">
            support@gatetest.io
          </a>{" "}
          and it gets fixed in the engine.
        </Callout>
        </div>
      </Section>
    </main>
  );
}
