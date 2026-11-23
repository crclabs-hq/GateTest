'use strict';

/**
 * GT-F.15 — a scan that was report-only, or cut short by --budget, never
 * wears a grade, on any surface that prints one; and an engine-fallback scan
 * is never headlined "Passed".
 *
 * Every case is half of a control pair: the report-only / cut / fallback run
 * reads NOT CHECKED or partial with no grade, and the full clean run beside it
 * still gets its grade and "passed". A test that only showed the withheld
 * grade would also pass if the code withheld every grade.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const ledger = require('./helpers/schema-ledger');

// The badge's visibility gate asks the migration ledger for 0009 (scan_history.visibility, repo_visibility_marks).
beforeEach(() => ledger.at(9));
afterEach(() => ledger.reset());
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { makeTempDir } = require('./helpers/tmp-dir');

const gs = require('../src/core/gate-status');
const { buildSummaryBody, gradeMain, gateOutcome } = require('../scripts/post-scan-summary-comment');
const { ConsoleReporter } = require('../src/reporters/console-reporter');
const { buildMarkdownComment, buildDescription } = require('../website/app/lib/github-callback');
const { buildGluecronPayload } = require('../website/app/lib/gluecron-callback');
const gv = require('../website/app/lib/gate-verdict');

const BUDGET_CUT = { seconds: 30, intended: 10, ran: 4, deferredCount: 6, deferred: ['a'] };
const BUDGET_ZERO = { seconds: 0, intended: 10, ran: 0, deferredCount: 10, deferred: ['a'] };

/** An on-disk report as the JSON reporter writes it. */
function report({ gateStatus = 'PASSED', enforcing = true, budget = null, errors = 0, total = 50, passed = 50 } = {}) {
  return {
    gatetest: { gateStatus },
    summary: {
      modules: { total, passed },
      checks: { errors, warnings: 0, blockingErrors: 0 },
      enforcing,
      budgetLimited: !!(budget && budget.deferredCount > 0),
      budget,
    },
    findings: [],
  };
}
const body = (r) => buildSummaryBody(r, { env: {}, owner: 'o', repo: 'r' });
const headline = (b) => b.split('\n').find((l) => l.startsWith('## '));

describe('gate-status.js — ONE ranking: a cut outranks report-only', () => {
  it('a report-only run the budget cut presents as the cut; an uncut report-only run stays report-only', () => {
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT, modules: { total: 4 } }), 'PARTIAL');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: BUDGET_ZERO }), 'NOT_CHECKED');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: { ...BUDGET_CUT, deferredCount: 0, ran: 10 } }), 'REPORT_ONLY');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'REPORT_ONLY', budget: null }), 'REPORT_ONLY');
  });
  it('BLOCKED keeps its place; PASSED is untouched', () => {
    assert.equal(gs.presentedGateStatus({ gateStatus: 'BLOCKED', budget: BUDGET_CUT }), 'BLOCKED');
    assert.equal(gs.presentedGateStatus({ gateStatus: 'PASSED', budget: null }), 'PASSED');
  });
  it('the engine verdict and its exit-code contract are unchanged', () => {
    assert.equal(gs.resolveGateStatus({ gateOpen: true, reportOnly: true, modulesRan: 4, budgetDeferred: 6 }), 'REPORT_ONLY');
  });
  it('the cut sentence is the one sentence, for a report-only cut too', () => {
    const sentence = gs.budgetVerdictSentence({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT });
    assert.equal(sentence, gs.budgetVerdictSentence({ gateStatus: 'PARTIAL', budget: BUDGET_CUT }));
    assert.match(sentence, /Partial: 4 of 10 modules ran/);
    assert.equal(gs.budgetVerdictSentence({ gateStatus: 'REPORT_ONLY', budget: null }), null, 'control: no cut, no sentence');
  });
  it('gradeWithheldReason: cut and report-only withhold, a full enforced pass does not', () => {
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'REPORT_ONLY', enforcing: false }), 'REPORT_ONLY');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT }), 'PARTIAL');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'BLOCKED', budget: BUDGET_CUT }), 'PARTIAL');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'NOT_CHECKED' }), 'NOT_CHECKED');
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'PASSED', enforcing: true, budget: null }), null);
    assert.equal(gs.gradeWithheldReason({ gateStatus: 'PASSED', budget: { ...BUDGET_CUT, deferredCount: 0 } }), null);
  });
});

describe('PR comment (scripts/post-scan-summary-comment.js)', () => {
  it('report-only: headline is NOT CHECKED, no grade', () => {
    const h = headline(body(report({ gateStatus: 'REPORT_ONLY', enforcing: false })));
    assert.match(h, /^## ◌ GateTest — Not checked/);
    assert.match(h, /report-only/);
    assert.doesNotMatch(h, /Grade|Not enforced|\/100/);
  });
  it('report-only AND budget-cut: the cut is the headline, with its one sentence, no grade', () => {
    const b = body(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_CUT, total: 4, passed: 4 }));
    assert.match(headline(b), /^## ◐ GateTest — Partial/);
    assert.doesNotMatch(headline(b), /Grade/);
    assert.ok(b.includes(gs.budgetVerdictSentence({ gateStatus: 'PARTIAL', budget: BUDGET_CUT })));
  });
  it('budget-cut (PARTIAL): partial headline, the partial sentence, no grade', () => {
    const b = body(report({ gateStatus: 'PARTIAL', budget: BUDGET_CUT, total: 4, passed: 4 }));
    assert.match(headline(b), /^## ◐ GateTest — Partial/);
    assert.doesNotMatch(headline(b), /Grade/);
    assert.match(b, /Partial: 4 of 10 modules ran and none blocked/);
  });
  it('budget-cut to nothing (NOT_CHECKED): NOT CHECKED, no grade (it was an "F 0/100" before)', () => {
    const b = body(report({ gateStatus: 'NOT_CHECKED', budget: BUDGET_ZERO, total: 0, passed: 0 }));
    assert.match(headline(b), /^## ◌ GateTest — Not checked/);
    assert.doesNotMatch(headline(b), /Grade/);
  });
  it('a BLOCKED run the budget also cut is still Blocked, but its subset is not graded', () => {
    const r = report({ gateStatus: 'BLOCKED', budget: BUDGET_CUT, errors: 2, total: 4, passed: 3 });
    r.summary.checks.blockingErrors = 2;
    assert.match(headline(body(r)), /^## ■ GateTest — Blocked · budget-limited$/);
  });
  it('control: a full clean enforced scan still gets its grade and "Passed"', () => {
    const h = headline(body(report()));
    assert.match(h, /^## ● GateTest — Passed · Grade A \(100\/100\)$/);
  });
  it('control: a full BLOCKED scan still carries its grade', () => {
    const r = report({ gateStatus: 'BLOCKED', errors: 3, passed: 47 });
    r.summary.checks.blockingErrors = 3;
    assert.match(headline(body(r)), /^## ■ GateTest — Blocked · Grade B/);
  });
  it('gateOutcome ranks the cut above report-only', () => {
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_CUT })), 'partial');
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false, budget: BUDGET_ZERO })), 'notChecked');
    assert.equal(gateOutcome(report({ gateStatus: 'REPORT_ONLY', enforcing: false })), 'reportOnly');
  });
});

describe('`gatetest grade` prints no grade for a cut or report-only run', () => {
  function runGrade(r) {
    const dir = makeTempDir('gt-f15-grade-');
    fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(r));
    let out = '';
    let err = '';
    const code = gradeMain(['--report', 'r.json'], { cwd: dir, stdout: { write: (s) => { out += s; } }, stderr: { write: (s) => { err += s; } } });
    return { code, out, err };
  }
  it('report-only, PARTIAL and NOT_CHECKED print nothing on stdout and say why on stderr', () => {
    for (const r of [
      report({ gateStatus: 'REPORT_ONLY', enforcing: false }),
      report({ gateStatus: 'PARTIAL', budget: BUDGET_CUT }),
      report({ gateStatus: 'NOT_CHECKED', budget: BUDGET_ZERO, total: 0, passed: 0 }),
    ]) {
      const { code, out, err } = runGrade(r);
      assert.equal(code, 0);
      assert.equal(out, '');
      assert.match(err, /not checked/);
    }
  });
  it('control: a full scan prints "<grade> <score>"', () => {
    assert.deepEqual(runGrade(report()), { code: 0, out: 'A 100\n', err: '' });
  });
});

describe('console summary', () => {
  const ANSI_RE = /\x1b\[[0-9;]*m/g; // eslint-disable-line no-control-regex
  function banner(summary) {
    const runner = new EventEmitter();
    new ConsoleReporter(runner);
    const lines = [];
    const original = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      runner.emit('suite:end', {
        modules: { passed: 4, total: 4 },
        checks: { total: 8, passed: 8, failed: 0, errors: 0, blockingErrors: 0, softErrors: 0, warnings: 0, infoFindings: 0 },
        fixes: { total: 0 },
        duration: 10,
        failedModules: [],
        ...summary,
      });
    } finally { console.log = original; }
    return lines.join('\n').replace(ANSI_RE, '');
  }
  it('report-only AND budget-cut reads as the cut, never as a bare REPORT ONLY', () => {
    const out = banner({ gateStatus: 'REPORT_ONLY', budget: BUDGET_CUT });
    assert.match(out, /GATE: ◐ PARTIAL/);
    assert.match(out, /Report only: the gate was not applied either/);
    assert.doesNotMatch(out, /GATE: PASSED|Grade/);
  });
  it('controls: uncut report-only keeps its banner, a full pass keeps GATE: PASSED', () => {
    assert.match(banner({ gateStatus: 'REPORT_ONLY', budget: null }), /REPORT ONLY — 0 errors, gate not applied/);
    assert.match(banner({ gateStatus: 'PASSED', budget: null }), /GATE: PASSED/);
  });
});

describe('host callbacks never headline a fallback or a cut as Passed', () => {
  const full = () => ({
    status: 'complete', engine: 'cli', totalIssues: 0, duration: 100,
    modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5, details: [] }],
    engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
  });
  const fallback = () => ({ ...full(), engine: 'runTier', engineMeta: undefined });
  const cut = () => ({
    ...full(),
    engineMeta: { gateStatus: 'PARTIAL', deferred: [], budget: { seconds: 30, intended: 4, ran: 1, deferredCount: 3 } },
  });
  const cutReportOnly = () => ({
    ...cut(),
    engineMeta: { gateStatus: 'REPORT_ONLY', deferred: [], budget: { seconds: 30, intended: 4, ran: 1, deferredCount: 3 } },
  });
  const comment = (r, mode = 'strict') => buildMarkdownComment('o/r', 'abc1234def', r, null, mode);

  it('engine fallback: PR comment headline and commit description say partial, not Passed', () => {
    const c = comment(fallback());
    assert.match(headline(c), /^## ◐ GateTest — Partial scan, not a pass — engine fallback$/);
    assert.doesNotMatch(headline(c), /Passed/);
    const d = buildDescription(fallback(), 'strict');
    assert.match(d, /^Partial — fallback ran 1 module/);
    assert.doesNotMatch(d, /passed/i);
  });
  it('engine fallback with findings that held back: still no "Passed"', () => {
    const r = { ...fallback(), totalIssues: 2 };
    assert.doesNotMatch(headline(comment(r)), /Passed/);
    assert.match(headline(comment(r)), /Partial scan, not a pass — engine fallback, 2 findings, none blocking/);
  });
  it('engine fallback: the Gluecron payload says partial, and its status is "error", never "passed"', () => {
    const p = buildGluecronPayload({ repository: 'o/r', sha: 'abc', ref: 'refs/heads/main', scanResult: fallback() });
    assert.equal(p.status, 'error');
    assert.match(p.summary, /^Partial scan, not a pass: the full engine was unavailable/);
    assert.doesNotMatch(p.summary, /modules? passed/);
  });
  it('the fallback sentence has one home (gate-verdict.js) and the comment quotes it', () => {
    assert.ok(comment(fallback()).includes(gv.fallbackSentence(fallback(), 1)));
    assert.equal(gv.fallbackSentence(full()), null);
  });
  it('budget cut: partial sentence, no Passed — and a report-only cut reads the same', () => {
    for (const r of [cut(), cutReportOnly()]) {
      assert.match(headline(comment(r)), /Partial scan, not a pass — 1 of 4 modules ran/);
      assert.doesNotMatch(comment(r), /All checks passed|Grade/);
      assert.match(buildDescription(r, 'strict'), /^Partial — 1 of 4 modules ran/);
      const g = buildGluecronPayload({ repository: 'o/r', sha: 'abc', scanResult: r });
      assert.match(g.summary, /^◐ Partial: 1 of 4 modules ran/);
      assert.equal(g.status, 'error', 'a cut run is never "passed" to the merge gate');
    }
  });
  it('controls: a full clean scan is still "All checks passed" / "N modules passed"', () => {
    assert.match(headline(comment(full())), /^## ● GateTest — All checks passed$/);
    assert.match(buildDescription(full(), 'strict'), /^All 1 module passed/);
    assert.equal(buildGluecronPayload({ repository: 'o/r', sha: 'abc', scanResult: full() }).summary, '1 module passed, 0 issues');
  });
});

// ── Review follow-up (PR 7303, REQUEST_CHANGES) ─────────────────────────────

const { loadTsRoute } = require('./helpers/load-ts-route');
const slack = require('../website/app/lib/slack-notifier');

const REPO_ROOT = path.join(__dirname, '..');
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');

/** A ScanResult as the engine returns it (the fields the verdict helpers read). */
function scanResult({ gateStatus = 'PASSED', budget = null, engine = 'cli', totalIssues = 0 } = {}) {
  return { status: 'complete', engine, totalIssues, modules: [{ name: 'a', issues: totalIssues }], engineMeta: { gateStatus, deferred: [], budget } };
}
const CUT_RESULT = () => scanResult({ gateStatus: 'PARTIAL', budget: BUDGET_CUT });

describe('gate-verdict.js — scoreForStorage: a cut scan stores no score', () => {
  it('a budget-cut scan with ZERO issues stores null (it was an A+ before)', () => {
    assert.equal(gv.scoreForStorage(CUT_RESULT()), null);
    assert.equal(gv.scoreForStorage(scanResult({ gateStatus: 'NOT_CHECKED', budget: BUDGET_ZERO })), null);
  });
  it('a report-only scan and an engine-fallback scan store null too', () => {
    assert.equal(gv.scoreForStorage(scanResult({ gateStatus: 'REPORT_ONLY' })), null);
    assert.equal(gv.scoreForStorage(scanResult({ engine: 'fallback' })), null);
  });
  it('a cut scan that also blocked stores null (the grade would score a subset)', () => {
    assert.equal(gv.scoreForStorage(scanResult({ gateStatus: 'BLOCKED', budget: BUDGET_CUT, totalIssues: 3 })), null);
  });
  it('control: a full scan still stores its score', () => {
    assert.equal(gv.scoreForStorage(scanResult()), 100);
    assert.equal(gv.scoreForStorage(scanResult({ gateStatus: 'BLOCKED', totalIssues: 3 })), 85);
    assert.equal(gv.scoreForStorage(scanResult({ totalIssues: 40 })), 0);
  });
  it('scan-executor stores the score through scoreForStorage, not its own 100 - 5n', () => {
    const src = readRepo('website/app/lib/scan-executor.ts');
    assert.match(src, /scoreForStorage\(result\)/);
    assert.doesNotMatch(src, /100 - result\.totalIssues \* 5/);
  });
});

describe('the two badge routes never render a letter for a cut scan', () => {
  class FakeResponse { constructor(body, init) { this.body = body; this.init = init; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
  const badgeSvg = () => loadTsRoute('app/lib/badge-svg.ts');
  // Both queries a badge sends (the public-visibility gate on scan_history, then `scans`) get these rows;
  // the repository counts as public so the stored-score behaviour under test is what is exercised.
  const dbWith = (rows) => ({ getDb: () => async () => rows.map((r) => ({ visibility: 'public', repo_url: 'https://github.com/o/r', ...r })) });

  function ownerRepoGet(rows) {
    const route = loadTsRoute('app/badge/[owner]/[repo]/route.ts', {
      'next/server': nextServer,
      '@/app/lib/db': dbWith(rows),
      '@/app/lib/badge-svg': badgeSvg(),
    });
    return route.GET({}, { params: Promise.resolve({ owner: 'o', repo: 'r' }) });
  }
  function apiBadgeGet(rows) {
    const route = loadTsRoute('app/api/badge/[repo]/route.ts', {
      'next/server': nextServer,
      '../../../lib/db': dbWith(rows),
      '../../../lib/badge-svg': badgeSvg(),
    });
    return route.GET({ nextUrl: { searchParams: new URLSearchParams('repo=o/r') } });
  }
  const noScore = [{ score: null, results: [{ name: 'a', issues: 0 }], completed_at: new Date().toISOString() }];
  const withScore = [{ score: 100, results: [{ name: 'a', issues: 0 }], completed_at: new Date().toISOString() }];

  it('/badge/:owner/:repo: a scan with no stored score reads "partial / not checked", no letter, no issue count', async () => {
    const svg = (await ownerRepoGet(noScore)).body;
    assert.match(svg, /partial \/ not checked/);
    assert.doesNotMatch(svg, />(?:A\+|A|A-|B\+|B|B-|C\+|C|C-|D\+|D|D-|F)</);
    assert.doesNotMatch(svg, /scored|issues? ·/);
  });
  it('/badge/:owner/:repo: control — a full scan still shows its letter and score', async () => {
    const svg = (await ownerRepoGet(withScore)).body;
    assert.match(svg, />A\+</);
    assert.match(svg, /scored A\+ \(100\/100\)/);
    assert.doesNotMatch(svg, /partial \/ not checked/);
  });
  it('/api/badge/:repo: a scan with no stored score reads "partial / not checked", no letter', async () => {
    const svg = (await apiBadgeGet(noScore)).body;
    assert.match(svg, /partial \/ not checked/);
    assert.doesNotMatch(svg, /A\+|\(100\)/);
  });
  it('/api/badge/:repo: control — a full scan still shows its letter', async () => {
    const svg = (await apiBadgeGet(withScore)).body;
    assert.match(svg, /A\+ \(100\)/);
    assert.doesNotMatch(svg, /partial/);
  });
  it('no scan at all is still "needs account scan" / "not scanned", not "partial"', async () => {
    assert.match((await ownerRepoGet([])).body, /needs account scan/);
    assert.match((await apiBadgeGet([])).body, /not scanned/);
  });
  it('neither route filters out the latest scan for having no score (an older A+ must not stand in for it)', () => {
    for (const rel of ['website/app/badge/[owner]/[repo]/route.ts', 'website/app/api/badge/[repo]/route.ts']) {
      assert.doesNotMatch(readRepo(rel), /score IS NOT NULL/, rel);
    }
  });
  it('the words come from the one helper', () => {
    assert.equal(gv.ungradedBadgeText(), 'partial / not checked');
  });
});

describe('Slack never says "Clean" or prints a grade for a cut or report-only run', () => {
  const text = (r) => JSON.stringify(slack.buildScanCompleteBlocks(r));
  const base = { repo_url: 'o/r', tier: 'quick', totalIssues: 0, duration: 1000, modules: [{ name: 'a', status: 'passed' }], healthScore: { grade: 'A', score: 100 } };
  it('a budget-cut run with 0 issues reads the partial sentence, no Clean, no Health line', () => {
    const t = text({ ...base, partial: { status: 'PARTIAL', sentence: gv.partialSentence(CUT_RESULT()) } });
    assert.match(t, /Partial: 4 of 10 modules ran/);
    assert.doesNotMatch(t, /Clean|Health|white_check_mark/);
  });
  it('an engineMeta-carrying result and an engine-fallback result are the same', () => {
    for (const r of [CUT_RESULT(), scanResult({ engine: 'fallback' })]) {
      const t = text({ ...base, ...r, healthScore: base.healthScore });
      assert.doesNotMatch(t, /Clean|Health/);
      assert.match(t, /not a pass/);
    }
  });
  it('a report-only run reads "Not checked", no Clean, no Health line', () => {
    const t = text({ ...base, ...scanResult({ gateStatus: 'REPORT_ONLY' }), healthScore: base.healthScore });
    assert.match(t, /Not checked/);
    assert.doesNotMatch(t, /Clean|Health/);
  });
  it('a cut run WITH findings keeps the finding count and still says partial', () => {
    const t = text({ ...base, totalIssues: 2, partial: { status: 'PARTIAL', sentence: gv.partialSentence(CUT_RESULT()) } });
    assert.match(t, /2 issue\(s\) found/);
    assert.match(t, /Partial:/);
  });
  it('control: a full clean run still says Clean and keeps its Health line', () => {
    const t = text(base);
    assert.match(t, /Clean/);
    assert.match(t, /Health:\*? .*A \(100\/100\)/);
  });
  it('the plain-text fallback of a cut run is not "clean" either (control: a full run is)', async () => {
    const posted = [];
    // The webhook goes through the guarded fetch (SSRF invariant), so the transport seam is fetch.
    // A public IP literal passes the guard with no DNS lookup, so the test stays network-free.
    const orig = globalThis.fetch;
    globalThis.fetch = async (_url, init) => { posted.push(JSON.parse(init.body)); return new Response('ok', { status: 200 }); };
    try {
      await slack.notifyScanComplete({ ...base, partial: { status: 'PARTIAL', sentence: 'x' } }, { webhookUrl: 'https://93.184.216.34/x' });
      await slack.notifyScanComplete(base, { webhookUrl: 'https://93.184.216.34/x' });
    } finally {
      globalThis.fetch = orig;
    }
    assert.equal(posted.length, 2);
    assert.doesNotMatch(posted[0].text, /clean/i);
    assert.match(posted[0].text, /partial \/ not checked/);
    assert.match(posted[1].text, /is clean!/);
  });
  it('the v1 scan route hands Slack the cut (partial) it needs', () => {
    assert.match(readRepo('website/app/api/v1/scan/route.ts'), /partial: partialSummaryOf\(result\)/);
  });
});

describe('action.yml and the CLI docs state the `grade` contract (Sync Rule)', () => {
  const action = readRepo('action.yml');
  it('the grade output description says it is empty for report-only and budget-cut runs', () => {
    const d = action.match(/\n {2}grade:\n {4}description: '([^\n]+)'/);
    assert.ok(d, 'grade output description not found');
    assert.match(d[1], /report-only/);
    assert.match(d[1], /--budget/);
  });
  it('a set threshold with no grade logs a ::warning:: and never fails the step, for a cut AND a report-only run', () => {
    const enforce = action.match(/- name: Enforce gate verdict[\s\S]+$/)[0];
    const branch = enforce.match(/elif \[ -n "\$THRESHOLD" \]; then[\s\S]+?esac/);
    assert.ok(branch, 'no elif branch for threshold-without-grade');
    assert.match(branch[0], /budget-cut\)[\s\S]*::warning title=GateTest grade gate did not run::[^\n]*cut short by --budget/);
    assert.match(branch[0], /report-only\)[\s\S]*::warning title=GateTest grade gate did not run::[^\n]*report-only/);
    assert.match(branch[0], /\*\)[\s\S]*no grade was computed/);
    assert.doesNotMatch(branch[0], /FAIL=1/, 'the grade gate must not fail on a missing grade');
  });
  it('control: a present grade is still compared and can still fail', () => {
    const enforce = action.match(/- name: Enforce gate verdict[\s\S]+$/)[0];
    assert.match(enforce, /\[ -n "\$THRESHOLD" \] && \[ -n "\$GRADE" \]/);
    assert.match(enforce, /is below threshold[^\n]*\n\s*FAIL=1/);
  });
  it('the grade step reads the reason back as the grade-withheld output, and gradeMain writes the token it greps', () => {
    assert.match(action, /grade-withheld=\$WITHHELD/);
    const run = (r) => {
      const dir = makeTempDir('gt-f15-token-');
      fs.writeFileSync(path.join(dir, 'r.json'), JSON.stringify(r));
      let err = '';
      gradeMain(['--report', 'r.json'], { cwd: dir, stdout: { write() {} }, stderr: { write: (s) => { err += s; } } });
      return err;
    };
    assert.match(run(report({ gateStatus: 'REPORT_ONLY', enforcing: false })), /not checked \(report-only\)/);
    assert.match(run(report({ gateStatus: 'PARTIAL', budget: BUDGET_CUT })), /not checked \(budget-cut\)/);
    assert.equal(run(report()), '');
  });
  it('--help and the README state the contract; README no longer says "Not enforced" / a grade badge', () => {
    const help = readRepo('bin/gatetest.js');
    assert.match(help, /NOTHING on\s+stdout for a report-only run, a run cut/);
    const readme = readRepo('README.md');
    assert.match(readme, /headlines "Not checked" with no grade/);
    assert.match(readme, /`gatetest grade` follows the same rule/);
    assert.doesNotMatch(readme, /grade badge never wears/);
    assert.doesNotMatch(readme, /Not enforced/);
  });
});
