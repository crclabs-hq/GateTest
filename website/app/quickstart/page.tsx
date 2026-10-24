/**
 * Quickstart: first honest result, then connect, baseline and the first
 * gated pull request (docs/onboarding-audit/05-synthesis.md §1 and §7 PR 8).
 *
 * Order matters. A visitor sees a result on their own machine before they
 * are asked to install anything; the baseline comes before the first PR so
 * the gate never opens by blocking on years of code the team did not write.
 * The model provider key is an optional extra at the end: nothing above it
 * needs one, so it is not presented as a step people "skip".
 *
 * Every command is imported from app/lib/cli-invocation.js, the same strings
 * the CLI recap and the baseline wizard print. No typed durations: a step
 * either shows a measured time or none.
 */

import Link from "next/link";
import type { ReactNode } from "react";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";
import CommandBlock from "../components/site/CommandBlock";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { siteUrl } from "@/app/lib/site-url";
import {
  BASELINE_INIT,
  FIRST_SCAN_SUITE,
  REPORT_ONLY_GRACE_DAYS,
  ciScanLine,
  npxCommand,
} from "@/app/lib/cli-invocation";
import { historyCheckList } from "@/app/lib/history-checks";

export const metadata = {
  alternates: { canonical: siteUrl("/quickstart") },
  title: "GateTest Quickstart: first result, baseline, first gated pull request",
  description:
    "Run GateTest on your machine with npx, connect the repository, capture a baseline so only new findings count, then open a pull request.",
};

const FIRST_SCAN = npxCommand(`--suite ${FIRST_SCAN_SUITE}`);
const BASELINE = npxCommand(BASELINE_INIT);
// The wizard WRITES only the baseline file; the .gatetest.json snippet it
// prints must be pasted by hand first (the step copy says so), or
// `git add .gatetest.json` fails with "did not match any files" and stages
// neither file.
const COMMIT_BASELINE = `git add .gatetest/baseline.json .gatetest.json
git commit -m "chore: GateTest baseline"`;
const CI_LINE = ciScanLine({ suite: "standard" });

export default function Quickstart() {
  return (
    <main>
      <PageHero
        align="center"
        eyebrow="Quickstart"
        title={<>First result, then the gate.</>}
        lede="Scan on your machine, connect the repository, capture a baseline so only new findings count, then open a pull request. Every step works without a model provider key."
      />

      <Section>
        <ol className="mx-auto max-w-4xl space-y-8" aria-label="Quickstart steps">
          <Step n="1" title="Scan on your machine">
            <p className="mb-4 text-sm text-muted">
              From the root of any repository. Node 20 or newer, no account,
              no install step.
            </p>
            <CommandBlock command={FIRST_SCAN} label="first scan command" />
            <Note>
              Your code stays on your machine. Anonymous module counts are sent
              unless <code className="text-foreground">GATETEST_NO_TELEMETRY=1</code>.
              The report ends with what was not checked, so a short run never
              reads as a clean one.
            </Note>
            <p className="mt-4 text-sm text-muted" data-testid="history-checks">
              On a repository with one commit, or a depth-1 clone,{" "}
              {historyCheckList((c) => c.readsUncommitted)} judge your staged
              and unstaged changes, and {historyCheckList((c) => !c.readsUncommitted)}{" "}
              needs commits to read. A check with nothing to judge is listed
              as not checked and does not run.
            </p>
          </Step>

          <Step n="2" title="Connect the repository">
            <p className="mb-4 text-sm text-muted">
              Install the GitHub App to check every push and pull request. It
              starts in advisory mode: nothing blocks until you set{" "}
              <code className="text-foreground">{`"mode": "strict"`}</code> in{" "}
              <code className="text-foreground">.gatetest.json</code>. The
              install page lists every permission the App asks for.
            </p>
            <Link href="/github/setup" className="btn-cta inline-flex min-h-11 items-center px-5 py-2.5 text-sm">
              Install the GitHub App
            </Link>
            <p className="mt-4 text-sm text-muted">
              On another git host, skip this step: the CI line in step 4 runs
              the gate in your own pipeline.
            </p>
          </Step>

          <Step n="3" title="Capture a baseline">
            <p className="mb-4 text-sm text-muted">
              Records every current finding in{" "}
              <code className="text-foreground">.gatetest/baseline.json</code>,
              so the CLI and the CI line fail only on new ones. It also prints
              a <code className="text-foreground">reportOnlyUntil</code> date{" "}
              {REPORT_ONLY_GRACE_DAYS} days out for{" "}
              <code className="text-foreground">.gatetest.json</code>: until
              then they report and never block.
            </p>
            <CommandBlock command={BASELINE} label="baseline command" />
            <p className="mb-3 mt-4 text-sm text-muted">
              Paste the printed snippet into{" "}
              <code className="text-foreground">.gatetest.json</code> (the
              wizard writes only the baseline file), then commit both:
            </p>
            <CommandBlock command={COMMIT_BASELINE} label="commit commands" />
            <p className="mt-4 text-sm">
              <Link href="/docs/baseline" className="inline-flex min-h-6 items-center text-accent hover:underline">
                How baseline, report-only and strict fit together
              </Link>
            </p>
          </Step>

          <Step n="4" title="Open your first pull request">
            <p className="mb-4 text-sm text-muted">
              With the App, the pull request gets a check and a comment on the
              lines it changed. Findings in files it did not touch are labelled
              pre-existing and never fail its check. The App does not read the
              baseline file yet; its switch is{" "}
              <code className="text-foreground">{`"mode": "strict"`}</code>.
            </p>
            <p className="mb-4 text-sm text-muted">
              In any other CI, add this line to the job:
            </p>
            <CommandBlock command={CI_LINE} label="CI command" />
            <Note>
              Before the <code className="text-foreground">reportOnlyUntil</code>{" "}
              date the line never fails the job. From that date, only findings
              that are not in the baseline fail it. Baselined findings stay
              visible in every report.
            </Note>
          </Step>

          <Step n="Optional" title="Auto-fix with a model provider key">
            <p className="text-sm text-muted">
              The gate above runs without a key. A model provider key adds{" "}
              <code className="text-foreground">gatetest fix --apply</code>,
              which proposes fixes for you to review. Set it as{" "}
              <code className="text-foreground">ANTHROPIC_API_KEY</code> in your
              shell or as a CI secret; usage is billed to your own provider
              account, and GateTest never stores the key.
            </p>
          </Step>
        </ol>
      </Section>

      <Section alt narrow title="Common questions">
        <div className="space-y-4">
          <Trouble q="The first scan blocked on code we did not write.">
            That is the backlog, not this change. Step 3 grandfathers it: run{" "}
            <code className="text-foreground">{BASELINE}</code>, commit the
            file, and from then on only new findings block.
          </Trouble>
          <Trouble q="We use GitLab, CircleCI or Bitbucket, not GitHub.">
            <code className="text-foreground">{npxCommand("--ci-init gitlab")}</code>{" "}
            writes a complete <code className="text-foreground">.gitlab-ci.yml</code>,{" "}
            <code className="text-foreground">--ci-init circleci</code> writes{" "}
            <code className="text-foreground">.circleci/config.yml</code> and{" "}
            <code className="text-foreground">--ci-init bitbucket</code> writes{" "}
            <code className="text-foreground">bitbucket-pipelines.yml</code>. It
            never overwrites a pipeline file you already have. On any
            other CI, the line in step 4 runs from your pipeline;{" "}
            <code className="text-foreground">--suite full</code> runs every
            module that applies to a repository, out of {TOTAL_MODULES} in the
            engine.
          </Trouble>
          <Trouble q="How do we make the gate block?">
            Two switches, both in <code className="text-foreground">.gatetest.json</code>.
            For the CLI and the CI line, the{" "}
            <code className="text-foreground">reportOnlyUntil</code> date ends
            report-only on its own. On the GitHub App,{" "}
            <code className="text-foreground">{`"mode": "strict"`}</code> turns
            the advisory check into a failing one.{" "}
            <Link href="/docs/baseline" className="text-accent hover:underline">Details</Link>.
          </Trouble>
        </div>
      </Section>

      <Section narrow>
        {/* A plain list, not a nav landmark: the site shell owns navigation
            (tests/site-shell.test.js), and three next-step links are content. */}
        <div className="text-center">
          <h2 className="mb-6 font-display text-2xl font-bold text-foreground sm:text-3xl">Next</h2>
          <ul className="flex flex-wrap justify-center gap-3">
            <li><Link href="/docs/baseline" className="btn-secondary inline-flex min-h-11 items-center rounded-xl px-6 py-3 text-sm font-semibold">Baseline and strict mode</Link></li>
            <li><Link href="/docs/configuration" className="btn-secondary inline-flex min-h-11 items-center rounded-xl px-6 py-3 text-sm font-semibold">Config and suppression</Link></li>
            <li><Link href="/docs/api" className="btn-secondary inline-flex min-h-11 items-center rounded-xl px-6 py-3 text-sm font-semibold">CLI reference</Link></li>
          </ul>
        </div>
      </Section>
    </main>
  );
}

/* ----------------------------- subcomponents ----------------------------- */

function Step({ n, title, children }: { n: string; title: string; children: ReactNode }) {
  const optional = !/^\d+$/.test(n);
  return (
    <li className="card p-6 sm:p-8">
      <div className="mb-4 flex items-start gap-4">
        <span
          className={`flex h-10 shrink-0 items-center justify-center rounded-lg border border-border font-[var(--font-mono)] font-bold text-foreground section-alt ${
            optional ? "px-3 text-xs uppercase tracking-wide" : "w-10"
          }`}
        >
          {optional ? n : <><span className="sr-only">Step </span>{n}</>}
        </span>
        <h2 className="min-w-0 flex-1 pt-1.5 font-display text-xl font-semibold text-foreground">{title}</h2>
      </div>
      <div className="pl-0 sm:pl-14">{children}</div>
    </li>
  );
}

function Note({ children }: { children: ReactNode }) {
  return (
    <p className="mt-4 rounded-lg border border-border p-3 text-xs text-muted section-alt">
      {children}
    </p>
  );
}

function Trouble({ q, children }: { q: string; children: ReactNode }) {
  return (
    <details className="card group p-4">
      <summary className="min-h-6 cursor-pointer font-semibold text-foreground group-open:mb-3">
        {q}
      </summary>
      <p className="text-sm text-muted">{children}</p>
    </details>
  );
}
