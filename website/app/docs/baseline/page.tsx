import type { Metadata } from "next";
import Link from "next/link";
import { Hero, Section, Callout } from "../../components/v2";
import CommandBlock from "../../components/site/CommandBlock";
import {
  BASELINE_INIT,
  REPORT_ONLY_GRACE_DAYS,
  ciScanLine,
  npxCommand,
} from "@/app/lib/cli-invocation";

/**
 * Baseline → report-only until <date> → strict: the one page that explains
 * how a gate is turned on over an existing codebase
 * (docs/onboarding-audit/05-synthesis.md §2 and §7 PR 8). The quickstart,
 * the CLI recap and the baseline wizard all point here, and every command
 * on it comes from app/lib/cli-invocation.js, the strings the CLI prints.
 *
 * Honest scope: the baseline file and `reportOnlyUntil` are read by the CLI
 * and the CI line. The GitHub App reads neither yet (its switch is
 * `mode: strict`, and it attributes findings to the changed lines), so the
 * table below says which switch each door honours instead of implying one
 * mechanism everywhere.
 */

export const metadata: Metadata = {
  title: "Baseline, report-only and strict mode | GateTest docs",
  description:
    "Turn a gate on over an existing codebase: capture a baseline, report without blocking until a date, then enforce on new findings only.",
  alternates: { canonical: "/docs/baseline" },
};

const BASELINE = npxCommand(BASELINE_INIT);
const CONFIG_SNIPPET = `{
  "reportOnlyUntil": "YYYY-MM-DD"
}`;
const STRICT_SNIPPET = `{
  "mode": "strict"
}`;
const H2 = "v2-h2 !text-2xl mb-3";

const DOORS: { what: string; cli: string; app: string }[] = [
  {
    what: ".gatetest/baseline.json",
    cli: "Read. Findings in it never block.",
    app: "Not read yet. Findings in files the pull request did not touch are labelled pre-existing and never fail its check.",
  },
  {
    what: "reportOnlyUntil",
    cli: "Read. Before the date the run reports and passes; from the date it enforces.",
    app: "Not read. The App starts in advisory mode instead.",
  },
  {
    what: "\"mode\": \"strict\"",
    cli: "Not used. The CLI enforces unless it is in report-only.",
    app: "Read. Advisory until it is set; then error findings in the change fail the check.",
  },
];

export default function BaselineDocs() {
  return (
    <main>
      <Section wrap={false}>
        <div className="v2-wrap">
          <Hero
            kicker="Docs · Baseline"
            title={<>Baseline, report-only, strict</>}
            lede={<>
              Turning a gate on over an existing codebase in three stages:
              grandfather what is there today, report without blocking until a
              date you choose, then enforce on new findings only.
            </>}
          />
        </div>
      </Section>

      <Section tight wrap={false}>
        <div className="v2-wrap-narrow">
          <section className="mb-12" aria-labelledby="stage-baseline">
            <h2 id="stage-baseline" className={H2}>1. Capture a baseline</h2>
            <p className="mb-4 text-muted">
              Run the wizard from the repository root. It scans, writes every
              current finding to{" "}
              <code className="font-mono text-sm">.gatetest/baseline.json</code>,
              and prints a count per module, a{" "}
              <code className="font-mono text-sm">.gatetest.json</code> snippet
              and the CI line below.
            </p>
            <CommandBlock command={BASELINE} label="baseline command" />
            <ul className="mt-4 list-disc space-y-2 pl-5 text-sm leading-relaxed text-muted">
              <li>
                Baselined findings stay <strong>visible</strong> in every report.
                They are left out of the gate decision, not hidden.
              </li>
              <li>
                The count is kept per file, so a new problem cannot hide behind
                an old one: a second empty catch in a file that had one
                baselined blocks again.
              </li>
              <li>
                Fix a baselined finding and it is gone for good. Run the wizard
                again after paying down debt to refresh the snapshot, or delete{" "}
                <code className="font-mono text-xs">.gatetest/baseline.json</code>{" "}
                to see everything again.
              </li>
            </ul>
          </section>

          <section className="mb-12" aria-labelledby="stage-report-only">
            <h2 id="stage-report-only" className={H2}>2. Report only, until a date</h2>
            <p className="mb-4 text-muted">
              The wizard prints this snippet with a date {REPORT_ONLY_GRACE_DAYS}{" "}
              days out. Before that date a run reports what it found and passes;
              from that date it enforces, with no second change to remember.
            </p>
            <CommandBlock command={CONFIG_SNIPPET} label=".gatetest.json snippet" prompt={false} />
            <p className="mt-4 text-sm leading-relaxed text-muted">
              Dates are UTC calendar days, and the date itself already enforces.
              The same switch is a flag:{" "}
              <code className="font-mono text-xs">--report-only-until YYYY-MM-DD</code>.{" "}
              <code className="font-mono text-xs">--strict</code> overrides it on
              a single run.
            </p>
          </section>

          <section className="mb-12" aria-labelledby="stage-strict">
            <h2 id="stage-strict" className={H2}>3. Enforce on new findings</h2>
            <p className="mb-4 text-muted">
              Commit the baseline file and the snippet, then add this line to
              your CI job. Once the date has passed, it fails the job only on
              findings that are not in the baseline.
            </p>
            <CommandBlock command={ciScanLine({ suite: "standard" })} label="CI command" />
            <p className="mb-4 mt-6 text-muted">
              The GitHub App has its own switch. It posts an advisory check
              until <code className="font-mono text-sm">.gatetest.json</code>{" "}
              says:
            </p>
            <CommandBlock command={STRICT_SNIPPET} label="strict mode snippet" prompt={false} />
          </section>

          <section className="mb-12" aria-labelledby="which-door">
            <h2 id="which-door" className={H2}>Which switch each door reads</h2>
            <div className="mb-4 overflow-x-auto">
              <table className="v2-table">
                <caption className="sr-only">How the CLI and the GitHub App treat each baseline switch</caption>
                <thead>
                  <tr>
                    <th scope="col">Switch</th>
                    <th scope="col">CLI and CI line</th>
                    <th scope="col">GitHub App</th>
                  </tr>
                </thead>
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
              Neither switch hides a finding. Everything baselined, held back
              or pre-existing is still listed in the report and the pull
              request comment, with its reason.
            </Callout>
          </section>

          <p className="text-sm text-muted">
            Suppressing a single false positive is a different tool:{" "}
            <Link href="/docs/configuration" className="text-accent hover:underline">
              configuration and suppression
            </Link>
            . New here? Start with the{" "}
            <Link href="/quickstart" className="text-accent hover:underline">quickstart</Link>.
          </p>
        </div>
      </Section>
    </main>
  );
}
