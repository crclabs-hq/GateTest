'use strict';

/**
 * GT-3.12 part 2 — every caller of the hosted engine renders a budget-cut run
 * as partial or not checked, so the engine's time budget is always on and the
 * `enforceBudget` opt-in flag is gone.
 *
 * Part 1 (gt-3-12-budget-surfaces.test.js) did /api/scan/run, /api/scan/status
 * and GET /api/v1/scans/:id. This file covers the rest: /api/scan/preview, the
 * playground stream and its non-streaming sibling, the synchronous
 * POST /api/v1/scan (Mode A repo_url and Mode B files[]), and the paid
 * checkout job (runScanJob).
 *
 * Every assertion is half of a control pair: the cut run reads partial / not
 * checked with no grade, and the full run beside it is unchanged. The route
 * files are TypeScript behind path aliases, so the logic they call is run for
 * real (gate-verdict.js, scan-grade.js, free-suite.js, the real engine) and
 * the routes are pinned to call it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const gv = require('../website/app/lib/gate-verdict.js');
const { computeScanGrade } = require('../website/app/lib/scan-grade.js');
const freeSuite = require('../website/app/lib/free-suite.js');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner.js');
const { HOSTED_SCAN_BUDGET_MS, STUCK_RUNNING_MINUTES } = require('../website/app/lib/scan-queue-store.js');

const MOD = (name, status = 'passed') => ({ name, status, checks: 3, issues: 0, duration: 5 });
const FULL = {
  engineUsed: 'cli',
  status: 'complete',
  modules: [MOD('syntax'), MOD('secrets')],
  totalIssues: 0,
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
};
const CUT = {
  engineUsed: 'cli',
  status: 'complete',
  modules: [MOD('syntax')],
  totalIssues: 0,
  engineMeta: {
    gateStatus: 'PARTIAL',
    deferred: [{ module: 'secrets', reason: 'budget 12s exhausted' }],
    budget: { seconds: 12, intended: 2, ran: 1, deferredCount: 1 },
  },
};
const NOTHING = {
  engineUsed: 'cli',
  status: 'complete',
  modules: [],
  totalIssues: 0,
  engineMeta: {
    gateStatus: 'NOT_CHECKED',
    deferred: [{ module: 'syntax', reason: 'budget 12s exhausted' }, { module: 'secrets', reason: 'budget 12s exhausted' }],
    budget: { seconds: 12, intended: 2, ran: 0, deferredCount: 2 },
  },
};
const COUNTS = { blocking: 0, held: 0, warning: 0, info: 0 };

describe('GT-3.12 part 2 — the flag is gone: the budget is always on, and bounded below the stuck threshold', () => {
  const FIXTURE = [
    { path: 'README.md', content: '# project\n' },
    { path: 'src/index.js', content: 'module.exports = function add(a, b) { return a + b; };\n' },
  ];

  it('a deadline alone stops the engine and reports not checked; with a generous one it runs in full (no flag involved)', async () => {
    const cut = await runFullEngine({ suite: 'quick', fileContents: FIXTURE, deadlineMs: Date.now() - 1 });
    assert.equal(gv.checkedOf(cut), 'not_checked');
    assert.equal(cut.modules.length, 0);
    // CONTROL
    const full = await runFullEngine({ suite: 'quick', fileContents: FIXTURE, deadlineMs: Date.now() + 120_000 });
    assert.equal(gv.checkedOf(full), 'full');
    assert.ok(full.modules.length >= 10);
  });

  it('no layer mentions the removed flag (a caller cannot forget to set it)', () => {
    for (const rel of [
      'website/app/lib/cli-engine-runner.js', 'website/app/lib/scan-engine-dispatch.ts', 'website/app/lib/scan-executor.ts',
      'website/app/lib/scan-worker.js', 'website/app/lib/scan-queue-store.js',
      'website/app/api/scan/run/route.ts', 'website/app/api/scan/preview/route.ts',
      'website/app/api/playground/scan/stream/route.ts', 'website/app/api/playground/scan/route.ts', 'website/app/api/v1/scan/route.ts',
    ]) assert.doesNotMatch(read(rel), /enforceBudget/, rel);
    assert.match(read('website/app/lib/cli-engine-runner.js'), /\.\.\.\(deadlineMs \? \{ budgetMs: Math\.max\(0, deadlineMs - Date\.now\(\)\) \} : \{\}\),/);
  });

  it('an api-host scan cannot outlive the stuck threshold un-time-boxed: the executor budget is the queue budget, and the threshold sits past it by a margin', () => {
    const exec = read('website/app/lib/scan-executor.ts');
    assert.match(exec, /const ENGINE_TIME_BUDGET_MS: number = HOSTED_SCAN_BUDGET_MS;/);
    assert.ok(STUCK_RUNNING_MINUTES * 60_000 > HOSTED_SCAN_BUDGET_MS, 'stuck threshold is past the budget');
    assert.equal(STUCK_RUNNING_MINUTES, 10);
    // The api-host job and the repo-host job call the same runScan with no flag.
    const worker = read('website/app/lib/scan-worker.js');
    assert.match(worker, /runScan\(targetUrl, runTier\)/);
    assert.match(worker, /const readOptions = \{ ref: job\.sha \|\| undefined, branchRef: job\.ref \|\| undefined, baseRef: job\.base_sha \|\| undefined, licensedModules, diffScope, \.\.\.\(rebase \? \{ rebase \} : \{\}\) \};/);
    assert.match(worker, /runScan\(repoUrl, scanTier, readOptions\)/);
  });
});

describe('GT-3.12 part 2 — the grade and the "locked" list never describe a run that was cut', () => {
  it('computeScanGrade: a cut run has no score and no letter, says the engine sentence, and still counts what the modules that ran found', () => {
    const cut = gv.partialSummaryOf(CUT);
    const g = computeScanGrade({ modules: CUT.modules, counts: { ...COUNTS, warning: 2 }, engineUsed: 'cli', cut });
    assert.equal(g.score, null);
    assert.equal(g.grade, '—');
    assert.equal(g.notChecked, true);
    assert.equal(g.summary, gv.partialSentence(CUT));
    assert.equal(g.warnings, 2, 'findings of the modules that ran are kept');
    assert.doesNotMatch(g.summary, /^Grade [A-F]/);

    const nothing = computeScanGrade({ modules: [], counts: COUNTS, engineUsed: 'cli', cut: gv.partialSummaryOf(NOTHING) });
    assert.equal(nothing.score, null);
    assert.equal(nothing.summary, gv.partialSentence(NOTHING));
    assert.match(nothing.summary, /Not checked/);
  });

  it('CONTROL computeScanGrade: the same modules from a full run are graded exactly as before', () => {
    const full = computeScanGrade({ modules: FULL.modules, counts: COUNTS, engineUsed: 'cli', cut: gv.partialSummaryOf(FULL) });
    assert.equal(gv.partialSummaryOf(FULL), null);
    assert.equal(full.score, 100);
    assert.equal(full.grade, 'A');
    assert.equal(full.notChecked, false);
    // and no `cut` argument at all (an older caller) is the same answer
    assert.deepEqual(computeScanGrade({ modules: FULL.modules, counts: COUNTS, engineUsed: 'cli' }), full);
    assert.equal(computeScanGrade({ modules: [], counts: COUNTS, engineUsed: 'cli' }).summary, 'Not checked — no module produced a result.');
  });

  it('describeFreeRun: a module the budget never reached is not "locked behind a paid scan"; a module the free suite does not run still is', () => {
    const catalogue = [{ title: 'Core', modules: [{ name: 'syntax' }, { name: 'secrets' }, { name: 'paidOnly' }] }];
    assert.deepEqual(gv.budgetDeferredNamesOf(CUT), ['secrets']);
    const cut = freeSuite.describeFreeRun(CUT, catalogue, 3);
    assert.deepEqual(cut.locked.map((m) => m.name), ['paidOnly'], 'secrets was not reached, not paid');
    // CONTROL: the full run beside it, and a run with no engineMeta (the fallback)
    const full = freeSuite.describeFreeRun(FULL, catalogue, 3);
    assert.deepEqual(full.locked.map((m) => m.name), ['paidOnly']);
    assert.deepEqual(gv.budgetDeferredNamesOf(FULL), []);
    const fb = freeSuite.describeFreeRun({ engineUsed: 'runTier', modules: [MOD('syntax')] }, catalogue, 3);
    assert.deepEqual(fb.locked.map((m) => m.name), ['secrets', 'paidOnly']);
    // A deferral that is not the budget (a held-back module) is still locked.
    const held = { ...CUT, engineMeta: { ...CUT.engineMeta, deferred: [{ module: 'secrets', reason: 'needs a key' }] } };
    assert.deepEqual(gv.budgetDeferredNamesOf(held), []);
  });
});

describe('GT-3.12 part 2 — /api/scan/preview', () => {
  const route = read('website/app/api/scan/preview/route.ts');

  it('real engine, cut vs full: a cut preview has partial + checked and an empty list that is not a pass; a full run is unchanged', async () => {
    const files = [{ path: 'README.md', content: '# p\n' }, { path: 'src/index.js', content: 'module.exports = 1;\n' }];
    const cut = await runFullEngine({ suite: 'quick', fileContents: files, deadlineMs: Date.now() - 1 });
    assert.equal(gv.checkedOf(cut), 'not_checked');
    assert.equal(gv.partialSummaryOf(cut).status, 'NOT_CHECKED');
    assert.deepEqual(freeSuite.freeSuiteFindings(cut.findings || []), [], 'no findings, and partial says that is not a pass');
    const full = await runFullEngine({ suite: 'quick', fileContents: files, deadlineMs: Date.now() + 120_000 });
    assert.equal(gv.checkedOf(full), 'full');
    assert.equal(gv.partialSummaryOf(full), null);
  });

  it('the route returns checked + partial and leads the next step with the engine sentence only on a cut run', () => {
    const shape = read('website/app/lib/preview-result-shape.ts');
    assert.match(shape, /const partial = gateVerdict\.partialSummaryOf\(result\);/);
    assert.match(shape, /checked: gateVerdict\.checkedOf\(result\),\s+partial,/);
    assert.match(shape, /nextStep: freeNextStep\(findings\.length, partial && partial\.sentence\),/);
    assert.match(shape, /cutSentence \? `\$\{cutSentence\} \$\{base\}` : base/, 'a full run keeps the unchanged message');
    assert.match(route, /nextStep: freeNextStep\(0\),/, 'the GET description is unchanged');
    // it reads the one definition, never a second one
    assert.match(shape, /require\("@\/app\/lib\/gate-verdict"\)/);
    assert.doesNotMatch(shape, /Not checked:|Partial:/);
  });

  it('the preview page never prints [PASS] / "all clear" for a cut run, and prints the sentence; a full run keeps both', () => {
    const ui = read('website/app/scan/preview/PreviewResults.tsx');
    assert.match(ui, /const cut = result\.partial && \(result\.partial\.status === "PARTIAL" \|\| result\.partial\.status === "NOT_CHECKED"\) \? result\.partial : null;/);
    assert.match(ui, /\{cut && \(\s+<div role="status" data-preview-cut=\{cut\.status\}[\s\S]*?\{cut\.sentence && <p className="text-sm text-muted">\{cut\.sentence\}<\/p>\}/);
    assert.match(ui, /\) : cut \? null : \(\s+<div className="rounded-xl bg-success\/5 border border-success\/20 p-6 text-center">\s+<p className="font-mono text-success font-semibold mb-1">\[PASS\]/, 'the green pass block only for an uncut run');
    assert.match(ui, /\{!result\.truncated && issueCount === 0 && !cut && \(/, 'no "all clear" upsell on a cut run');
    // CONTROL: the pass block and the all-clear card are still there for the full run.
    assert.match(ui, /\[PASS\] \{modulesRunLabel\} — no issues found/);
    assert.match(ui, /: all clear\./);
  });
});

describe('GT-3.12 part 2 — the playground (stream and non-streaming)', () => {
  const stream = read('website/app/api/playground/scan/stream/route.ts');
  const plain = read('website/app/api/playground/scan/route.ts');

  it('both routes grade through the cut and return partial + checked', () => {
    assert.match(stream, /const partial = gateVerdict\.partialSummaryOf\(judged\);\s+const verdict = scanGrade\.computeScanGrade\(\{ modules, counts, engineUsed: engine\.engineUsed, cut: partial \}\);/);
    assert.match(stream, /partial,\s+checked: gateVerdict\.checkedOf\(judged\),/);
    assert.match(plain, /const partial = gateVerdict\.partialSummaryOf\(result\);\s+const verdict = scanGrade\.computeScanGrade\(\{ modules: result\.modules, counts, engineUsed, cut: partial \}\);/);
    assert.match(plain, /partial,\s+checked:\s+gateVerdict\.checkedOf\(result\),/);
    // the locked list reads the run's engineMeta so budget-deferred modules are not locked
    assert.match(plain, /engineUsed, engineMeta: result\.engineMeta \}, MODULE_CATEGORIES/);
    assert.match(stream, /freeSuite\.describeFreeRun\(engine, MODULE_CATEGORIES, totalModules\)/, 'the stream passes the whole dispatch result, engineMeta included');
  });

  it('what the page receives for a cut run: no grade, the sentence as the summary, checked "partial"; a full run is graded', () => {
    const view = (r) => {
      const partial = gv.partialSummaryOf(r);
      return { partial, checked: gv.checkedOf(r), verdict: computeScanGrade({ modules: r.modules, counts: COUNTS, engineUsed: r.engineUsed, cut: partial }) };
    };
    const cut = view(CUT);
    assert.equal(cut.checked, 'partial');
    assert.equal(cut.verdict.score, null);
    assert.equal(cut.verdict.summary, cut.partial.sentence);
    const nothing = view(NOTHING);
    assert.equal(nothing.checked, 'not_checked');
    assert.equal(nothing.verdict.score, null);
    // CONTROL
    const full = view(FULL);
    assert.equal(full.checked, 'full');
    assert.equal(full.partial, null);
    assert.equal(full.verdict.score, 100);
  });

  it('the /playground page wires the cut notice and the no-grade ring from the component that decides them (rendered in tests/playground-result-verdict.test.js)', () => {
    const page = read('website/app/playground/page.tsx');
    const comp = read('website/app/playground/_components/ResultVerdict.tsx');
    // The page derives both decisions from the one component, never inline.
    assert.match(page, /const resultCut = result \? cutOf\(result\.partial\) : null;/);
    assert.match(page, /<VerdictNotices notEngine=\{resultNotEngine\} engineNote=\{result\.engineNote\} cut=\{resultCut\} \/>/);
    assert.match(page, /<GradeRing\s+grade=\{result\.grade\}\s+score=\{result\.healthScore\}/);
    // The component keeps the cut statuses and the sentence line.
    assert.match(comp, /partial\.status === "PARTIAL" \|\| partial\.status === "NOT_CHECKED"/);
    assert.match(comp, /\{cut\.sentence && <p className="text-xs text-muted">\{cut\.sentence\}<\/p>\}/);
    // The "N of M modules ran. The rest are not in the free suite" line is the component's, dropped for a cut run (rendered in the verdict test).
    assert.match(page, /<ModulesRanNote ran=\{result\.freeModules \?\? result\.modules\.length\} total=\{result\.totalModules\} cut=\{resultCut\} suiteLabel=\{FREE_SUITE_LABEL\} \/>/);
    // CONTROL: the line a full run shows is still there.
    assert.match(comp, /modules ran\. The rest are not in the \{suiteLabel\}\./);
    assert.match(page, /if \(completed\.partial\?\.sentence\) addLine\("info", completed\.partial\.sentence\);/);
  });
});

describe('GT-3.12 part 2 — POST /api/v1/scan, Mode A (repo_url) and Mode B (files[])', () => {
  const route = read('website/app/api/v1/scan/route.ts');
  const exec = read('website/app/lib/scan-executor.ts');

  it('one payload serves both modes and carries checked next to partial and engine', () => {
    assert.match(route, /partial: partialSummaryOf\(result\),[\s\S]*?checked: checkedOf\(result\),\s+engine: result\.engine,/);
    assert.equal((route.match(/const payload = \{/g) || []).length, 1, 'Mode A and Mode B share one payload');
    assert.match(route, /result = await runScanDirect\(directFiles, tier, project \|\| undefined\);/);
    assert.match(route, /result = await runScan\(repoUrl, tier\);/);
  });

  it('Mode B keeps the engine and its verdict: runScanDirect returns engine and engineMeta (it dropped both, so Mode B could never be partial)', () => {
    const direct = exec.slice(exec.indexOf('export async function runScanDirect'), exec.indexOf('const GITLAB_URL_RE'));
    assert.match(direct, /const \{ modules, totalIssues, engineUsed, engineMeta \} = await runEngineForTier\(/);
    assert.match(direct, /engine: engineUsed,\s+engineMeta,/);
    assert.match(direct, /deadlineMs: startTime \+ getHostedScanBudgetMs\(normalisedTier\),/);
  });

  it('the Mode B result reads partial / not checked when cut and full when not (the result shape runScanDirect now returns)', () => {
    const direct = (r) => ({ status: 'complete', modules: r.modules, totalIssues: r.totalIssues, engine: r.engineUsed, engineMeta: r.engineMeta });
    const cut = direct(CUT);
    assert.equal(gv.checkedOf(cut), 'partial');
    assert.equal(gv.partialSummaryOf(cut).status, 'PARTIAL');
    assert.equal(cut.engine, 'cli');
    assert.equal(gv.checkedOf(direct(NOTHING)), 'not_checked');
    assert.equal(gv.gradeWithheldOf(cut), 'PARTIAL', 'no score for it either');
    // CONTROL
    const full = direct(FULL);
    assert.equal(gv.checkedOf(full), 'full');
    assert.equal(gv.partialSummaryOf(full), null);
    assert.equal(gv.gradeWithheldOf(full), null);
  });

  it('the docs describe checked for the synchronous response, on both docs surfaces, and Mode B is not documented as unsupported', () => {
    const md = read('docs/api/v1.md');
    const page = read('website/app/docs/api/page.tsx');
    assert.match(md, /^\| `checked` \| `"full"` \\\| `"partial"` \\\| `"not_checked"` \|/m);
    assert.match(page, /<td className="v2-mono text-xs">checked<\/td>\s+<td className="text-xs">\{'"full" \| "partial" \| "not_checked"'\}<\/td>/);
    assert.match(page, /"checked": "full",/);
    for (const [name, src] of [['v1.md', md], ['page.tsx', page]]) {
      assert.doesNotMatch(src, /Mode B[^.\n]*(does not|doesn't|not yet) report/i, `${name} still says Mode B does not report partial / engine`);
    }
    assert.equal(read('website/app/docs/api/page.tsx').charCodeAt(0), 0xFEFF, 'the docs page keeps its BOM');
  });
});

describe('GT-3.12 part 2 — the paid checkout job (runScanJob) keeps the cut', () => {
  const exec = read('website/app/lib/scan-executor.ts');

  it('the verdict and budget numbers are written to the payment intent, so /api/scan/status keeps saying partial', () => {
    assert.match(exec, /\.\.\.gateMetadataParams\(result\.engineMeta, result\.modules\),/);
    const flat = (m) => Object.fromEntries(Object.entries(gv.gateMetadataParams(m)).map(([k, v]) => [k.replace(/^metadata\[|\]$/g, ''), v]));
    const stored = { engineMeta: gv.engineMetaFromMetadata(flat(CUT.engineMeta)) };
    assert.equal(gv.checkedOf(stored), 'partial');
    // CONTROL: a full run stores a PASSED verdict and reads full.
    assert.equal(gv.checkedOf({ engineMeta: gv.engineMetaFromMetadata(flat(FULL.engineMeta)) }), 'full');
  });

  it('the stored summary names the cut; a full run keeps "N modules, M issues"', () => {
    assert.match(exec, /const summaryText = result\.error \? customerReason\(result\.error, undefined, "failed"\) : `\$\{result\.totalModules\} modules, \$\{result\.totalIssues\} issues\$\{cutSentence \? ` — \$\{cutSentence\}` : ""\}`;/);
    assert.equal(gv.partialSentence(FULL), null, 'no suffix for a full run');
    assert.ok(gv.partialSentence(CUT).length > 0);
  });
});

// ---------------------------------------------------------------------------
// The REAL route handlers (tests/helpers/route-harness.js). Only the network
// edge is doubled; for the free routes the dispatcher and the engine are real
// too, with the deadline moved into the past for the "cut" half of each pair,
// so the budget cut is the engine's own, not a fixture's.
// ---------------------------------------------------------------------------
const { loadRoute, loadStreamPost, readSse, installTsRequire } = require('./helpers/route-harness');
const { loadTsRoute } = require('./helpers/load-ts-route');

installTsRequire();
const realDispatch = require('../website/app/lib/scan-engine-dispatch.ts');

// 'cut'   = the engine stopped starting modules AFTER the first one ran: the CUT fixture, which is what the
//           engine returns for such a run (deterministic: a real mid-run cut would depend on module timing).
// 'empty' = the real dispatcher and engine with the deadline already past: no module ran at all.
// 'full'  = the real dispatcher and engine with time to spare.
// What the engine returns when the budget ran out after the first hosted quick module: that one ran, every other
// hosted module is deferred (the free routes must not call those "locked": they were never reached, not paid).
function cutAfterFirst() {
  const [first, ...rest] = realDispatch.hostedModulesForTier('quick') || [];
  return {
    ...CUT,
    modules: [MOD(first)],
    findings: [],
    duration: 12,
    engine: 'cli',
    engineMeta: {
      ...CUT.engineMeta,
      deferred: rest.map((module) => ({ module, reason: 'budget 12s exhausted' })),
      budget: { seconds: 12, intended: rest.length + 1, ran: 1, deferredCount: rest.length },
    },
  };
}

function dispatchDouble(mode) {
  return {
    hostedModulesForTier: realDispatch.hostedModulesForTier,
    runEngineForTier: mode === 'cut'
      ? async () => cutAfterFirst()
      : (input) => realDispatch.runEngineForTier({
        ...input,
        deadlineMs: mode === 'empty' ? Date.now() - 1 : Date.now() + 120_000,
      }),
  };
}

function gitHostDouble() {
  return {
    withoutServerCredential: (_host, _supplied, fn) => fn(),
    loadRepoFiles: async () => ({
      paths: ['index.js', 'README.md'],
      fileContents: [{ path: 'index.js', content: 'module.exports = 1;\n' }, { path: 'README.md', content: '# p\n' }],
      source: 'anonymous-archive',
      truncated: false,
    }),
    resolveBaseBranchSha: async () => ({ sha: 'b'.repeat(40), defaultBranch: 'main', source: 'github' }),
  };
}

const freeRequest = (ip, body) => ({
  headers: { get: (h) => (h === 'x-forwarded-for' ? ip : null) },
  json: async () => body,
  cookies: { get: () => undefined },
});

describe('GT-3.12 part 2 — the real preview shaper (GET /api/scan/request/:id), engine cut vs full', () => {
  // The worker runs the engine (runScan) and stores its result; the poll route shapes that stored row with the real shaper.
  const { shapePreviewResult } = loadRoute('website/app/lib/preview-result-shape.ts', {});
  const post = (mode) => async () => {
    const r = await dispatchDouble(mode).runEngineForTier({
      tier: 'quick', owner: 'o', repo: 'r',
      files: ['index.js', 'README.md'],
      fileContents: [{ path: 'index.js', content: 'module.exports = 1;\n' }, { path: 'README.md', content: '# p\n' }],
    });
    const shaped = shapePreviewResult({ status: 'complete', ...r, duration: r.duration ?? 1 }, 'o/r');
    return { status: shaped.status, headers: { get: () => (shaped.status === 503 ? '30' : null) }, json: async () => shaped.body };
  };

  it('cut after one module: partial, the engine sentence in partial and in the next step, no findings that read as a pass', async () => {
    const res = await post('cut')(freeRequest('198.51.100.51', { repoUrl: 'https://github.com/o/r' }));
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.checked, 'partial');
    assert.equal(body.partial.status, 'PARTIAL');
    assert.match(body.partial.sentence, /Partial/);
    assert.ok(body.nextStep.message.startsWith(body.partial.sentence), 'the next step leads with the one sentence');
    assert.deepEqual(body.modulesRun, [cutAfterFirst().modules[0].name]);
    assert.equal(body.total, 0);
  });

  it('the page prints the busy sentence for the 503 not_checked body (api-error.js carries the same words as scan-error.js)', () => {
    const { customerApiError } = require('../website/app/lib/api-error');
    const busy = require('../website/app/lib/scan-error').scanErrorView('busy').sentence;
    assert.equal(customerApiError({ ok: false, code: 'not_checked', reason: 'busy' }, 'Preview scan failed'), busy);
    // CONTROL: an unknown code still prints the page's own fallback.
    assert.equal(customerApiError({ code: 'nope' }, 'Preview scan failed'), 'Preview scan failed');
  });

  it('empty: a run that scanned nothing is a 503 not_checked with the one busy sentence, never a 200 with no findings', async () => {
    // free-suite.js emptyRunReasonOf: zero modules is not a result.
    const res = await post('empty')(freeRequest('198.51.100.53', { repoUrl: 'https://github.com/o/r' }));
    const body = await res.json();
    assert.equal(res.status, 503);
    assert.match(read('website/app/api/scan/request/[id]/route.ts'), /"Retry-After": "30"/, 'the poll route sends the header with the 503');
    assert.equal(body.ok, false);
    assert.equal(body.code, 'not_checked');
    assert.equal(body.reason, 'busy');
    assert.equal(body.checked, 'not_checked');
    assert.ok(body.message.startsWith(require('../website/app/lib/scan-error').scanErrorView('busy').sentence), 'the sentence is the one definition');
    assert.equal(body.findings, undefined, 'no findings list that could read as a pass');
  });

  it('CONTROL full: checked "full", partial null, the next step is the unchanged one', async () => {
    const res = await post('full')(freeRequest('198.51.100.52', { repoUrl: 'https://github.com/o/r' }));
    const body = await res.json();
    assert.equal(body.checked, 'full');
    assert.equal(body.partial, null);
    assert.ok(body.modulesRun.length >= 1);
    assert.equal(body.nextStep.message, 'Run the CLI locally for the full report, or scan again on /playground.');
  });
});

describe('GT-3.12 part 2 — the real /api/playground/scan/stream handler, engine cut vs full', () => {
  const stream = (mode) => loadStreamPost({
    '@/app/lib/scan-engine-dispatch': dispatchDouble(mode),
    '@/app/lib/gluecron-client': gitHostDouble(),
    '@/app/lib/free-scan-viewer': { resolveFreeScanViewer: async () => ({ signedIn: false, canSignIn: false, login: null, canFix: false }) },
    '@/app/lib/customer-session': { CUSTOMER_COOKIE_NAME: 'gt_customer' },
  });
  const run = async (mode, ip) => {
    const res = await stream(mode)(freeRequest(ip, { repo_url: 'https://github.com/o/r' }));
    const events = await readSse(res);
    return { events, complete: (events.find((e) => e.event === 'complete') || {}).data };
  };

  it('cut after one module: no grade, no score, the sentence as the summary, partial, and no module is "locked" for being unreached', async () => {
    const { events, complete } = await run('cut', '198.51.100.61');
    assert.ok(complete, JSON.stringify(events.filter((e) => e.event === 'error')));
    assert.equal(complete.checked, 'partial');
    assert.equal(complete.partial.status, 'PARTIAL');
    assert.equal(complete.grade, '—');
    assert.equal(complete.healthScore, null);
    assert.ok(complete.gradeSummary.startsWith(complete.partial.sentence));
    const deferred = new Set(realDispatch.hostedModulesForTier('quick') || []);
    const locked = events.filter((e) => e.event === 'module:locked').map((e) => e.data.name);
    for (const name of deferred) assert.ok(!locked.includes(name), `${name} was never reached, not paid`);
    assert.ok(locked.length > 0, 'control: modules outside the free suite are still locked');
  });

  it('empty: a run that scanned nothing is an error event with the busy sentence, no complete event, no grade', async () => {
    const { events, complete } = await run('empty', '198.51.100.63');
    assert.equal(complete, undefined, 'a run that scanned nothing is never a complete event');
    const err = events.find((e) => e.event === 'error');
    assert.ok(err, 'an error event is sent');
    assert.equal(err.data.code, 'busy');
    assert.equal(err.data.error, require('../website/app/lib/scan-error').scanErrorView('busy').sentence);
  });

  it('CONTROL full: graded, partial null, checked "full"', async () => {
    const { complete } = await run('full', '198.51.100.62');
    assert.equal(complete.checked, 'full');
    assert.equal(complete.partial, null);
    assert.equal(typeof complete.healthScore, 'number');
    assert.notEqual(complete.grade, '—');
    assert.match(complete.gradeSummary, /^Grade /);
  });
});

describe('GT-3.12 part 2 — the real /api/playground/scan handler (non-streaming)', () => {
  const post = (scanResult) => loadRoute('website/app/api/playground/scan/route.ts', {
    '@/app/lib/scan-executor': { runScan: async () => scanResult },
    '@/app/lib/gluecron-client': gitHostDouble(),
  }).POST;
  const asScanResult = (r) => ({ status: 'complete', modules: r.modules, totalModules: r.modules.length, completedModules: r.modules.length, totalIssues: r.totalIssues, totalFixed: 0, duration: 9, engine: 'cli', findings: [], engineMeta: r.engineMeta });

  it('cut: partial, checked and no grade; CONTROL full: graded, partial null', async () => {
    const cut = await (await post(asScanResult(CUT))(freeRequest('198.51.100.71', { repo_url: 'https://github.com/o/r' }))).json();
    assert.equal(cut.checked, 'partial');
    assert.equal(cut.partial.status, 'PARTIAL');
    assert.equal(cut.healthScore, null);
    assert.equal(cut.grade, '—');
    assert.equal(cut.gradeSummary, cut.partial.sentence);

    const full = await (await post(asScanResult(FULL))(freeRequest('198.51.100.72', { repo_url: 'https://github.com/o/r' }))).json();
    assert.equal(full.checked, 'full');
    assert.equal(full.partial, null);
    assert.equal(full.healthScore, 100);
  });
});

describe('GT-3.12 part 2 — the real POST /api/v1/scan handler, Mode A and Mode B', () => {
  const key = { id: 'k1', name: 'Platform A', key_prefix: 'gt_live_abcd', tier_allowed: 'full', rate_limit_per_hour: 100 };
  const handler = (scanResult) => loadRoute('website/app/api/v1/scan/route.ts', {
    '@/app/lib/api-key': {
      authenticateApiKey: async () => ({ ok: true, key }),
      checkRateLimit: async () => null,
      findIdempotentCall: async () => null,
      recordApiCall: async () => {},
    },
    '@/app/lib/scan-executor': { runScan: async () => scanResult, runScanDirect: async () => scanResult },
    '@/app/lib/slack-notifier': { notifyScanComplete: async () => {} },
  }).POST;
  const req = (body) => ({ headers: { get: () => null }, json: async () => body });
  // What runScan / runScanDirect return: Mode B now carries engine + engineMeta like Mode A.
  const result = (r) => ({ status: 'complete', modules: r.modules, totalIssues: r.totalIssues, duration: 9, authSource: 'app', engine: r.engineUsed, engineMeta: r.engineMeta });
  const A = { repo_url: 'https://github.com/o/r', tier: 'quick' };
  const B = { files: [{ path: 'a.js', content: 'x' }], tier: 'quick', project: 'p' };

  for (const [label, body] of [['Mode A (repo_url)', A], ['Mode B (files[])', B]]) {
    it(`${label}: a budget-cut run answers checked partial with the sentence; a not-checked run answers not_checked; a full run is checked "full" with partial null`, async () => {
      const cut = await (await handler(result(CUT))(req(body))).json();
      assert.equal(cut.checked, 'partial');
      assert.equal(cut.partial.status, 'PARTIAL');
      assert.equal(cut.partial.sentence, gv.partialSentence(CUT));
      assert.equal(cut.engine, 'cli');
      assert.equal(cut.status, 'complete', 'status still says the scan stopped');

      const nothing = await (await handler(result(NOTHING))(req(body))).json();
      assert.equal(nothing.checked, 'not_checked');
      assert.equal(nothing.partial.status, 'NOT_CHECKED');

      // CONTROL
      const full = await (await handler(result(FULL))(req(body))).json();
      assert.equal(full.checked, 'full');
      assert.equal(full.partial, null);
      assert.equal(full.engine, 'cli');
      assert.equal(full.totalIssues, 0);
    });
  }
});

// ---------------------------------------------------------------------------
// The paid scan's DB path. runScanJob stores the row; /api/scan/status reads it
// first (stripe-webhook inserts the row, so this is the normal path, not the
// fallback). Review of PR 7334: a cut paid scan was stored completed with
// score null and read back as { status: "complete", score: 0, totalIssues: 0 }
// with no partial, checked or engineMeta: "Scan Complete / All Clear".
// ---------------------------------------------------------------------------
describe('GT-3.12 part 2 — the paid scan DB branch of /api/scan/status (real handler)', () => {
  const ran = (name, issues = 0) => ({ name, status: issues ? 'failed' : 'passed', checks: 3, issues, duration: 5 });

  // The row runScanJob writes for a run: its modules plus the ones the budget never started.
  const rowFor = (r, { score } = {}) => ({
    id: 'scn_1', session_id: 'cs_1', repo_url: 'https://github.com/o/r', tier: 'full', status: 'completed',
    score: score === undefined ? gv.scoreForStorage(r) : score,
    results: JSON.parse(JSON.stringify([...r.modules, ...gv.deferredModulesForStorage(r)])),
    summary: 'x', duration_ms: 1200, modules_run: r.modules.map((m) => m.name), created_at: new Date(), completed_at: new Date(),
  });
  // The route's own specifiers are mocked (tests/helpers/load-ts-route.js, the
  // helper GT-F.84's status test uses): the DB and the response constructor.
  class FakeResponse { static json(body, init) { return { json: body, init }; } }
  const handler = (rows) => loadTsRoute('app/api/scan/status/route.ts', {
    'next/server': { NextResponse: FakeResponse, NextRequest: class {} },
    '../../../lib/db': { getDb: () => async () => rows },
  }).GET;
  const get = async (row) => (await handler([row])({ nextUrl: { searchParams: new URLSearchParams({ id: 'cs_1' }) } })).json;

  const PAID_FULL = { modules: [ran('syntax'), ran('secrets')], totalIssues: 0, engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null } };
  const PAID_CUT = {
    modules: [ran('syntax')], totalIssues: 0,
    engineMeta: { gateStatus: 'PARTIAL', deferred: [{ module: 'secrets', reason: 'budget 240s exhausted' }, { module: 'headers', reason: 'budget 240s exhausted' }], budget: { seconds: 240, intended: 3, ran: 1, deferredCount: 2 } },
  };
  const PAID_NOTHING = {
    modules: [], totalIssues: 0,
    engineMeta: { gateStatus: 'NOT_CHECKED', deferred: [{ module: 'syntax', reason: 'budget 240s exhausted' }, { module: 'secrets', reason: 'budget 240s exhausted' }], budget: { seconds: 240, intended: 2, ran: 0, deferredCount: 2 } },
  };

  it('the write path keeps what the budget never started beside what ran, and withholds the score', () => {
    const cut = rowFor(PAID_CUT);
    assert.deepEqual(cut.results.map((m) => m.name), ['syntax', 'secrets', 'headers']);
    assert.deepEqual(cut.results.slice(1).map((m) => m.skipped), [gv.BUDGET_SKIP_REASON, gv.BUDGET_SKIP_REASON]);
    assert.equal(cut.score, null);
    assert.deepEqual(cut.modules_run, ['syntax'], 'modules_run is only what ran');
    // CONTROL: a full run stores exactly its modules.
    const full = rowFor(PAID_FULL);
    assert.deepEqual(full.results.map((m) => m.name), ['syntax', 'secrets']);
    assert.equal(full.score, 100);
    assert.deepEqual(gv.deferredModulesForStorage(PAID_FULL), []);
    // The one function builds both the stored mark and the summary sentence's source.
    assert.ok(read('website/app/lib/scan-executor.ts').includes('JSON.stringify([...result.modules, ...deferredModulesForStorage(result)])'));
  });

  it('a budget-cut paid row answers partial, names what did not run, has no score and is never "complete, score 0"', async () => {
    const body = await get(rowFor(PAID_CUT));
    assert.equal(body.status, 'complete', 'the scan stopped');
    assert.equal(body.checked, 'partial');
    assert.equal(body.partial.status, 'PARTIAL');
    assert.equal(body.partial.ran, 1);
    assert.equal(body.partial.intended, 3);
    assert.equal(body.partial.deferred, 2);
    assert.equal(body.partial.seconds, 240);
    assert.match(body.partial.sentence, /Partial: 1 of 3 modules ran/);
    assert.deepEqual(body.engineMeta.deferred.map((d) => d.module), ['secrets', 'headers']);
    assert.equal(body.score, null);
    assert.equal(body.gradeWithheld, 'PARTIAL');
    assert.equal(body.completedModules, 1, 'only the module that ran counts as completed');
    assert.equal(body.totalIssues, 0);
  });

  it('a paid row that started nothing answers not_checked (it stored results = [] before, and read as a clean empty scan)', async () => {
    const body = await get(rowFor(PAID_NOTHING));
    assert.equal(body.checked, 'not_checked');
    assert.equal(body.partial.status, 'NOT_CHECKED');
    assert.match(body.partial.sentence, /Not checked/);
    assert.equal(body.score, null);
    assert.equal(body.gradeWithheld, 'NOT_CHECKED');
    assert.equal(body.completedModules, 0);
  });

  it('CONTROL: a full paid row is unchanged — checked full, partial null, the stored score', async () => {
    const body = await get(rowFor(PAID_FULL));
    assert.equal(body.status, 'complete');
    assert.equal(body.checked, 'full');
    assert.equal(body.partial, null);
    assert.equal(body.engineMeta, null);
    assert.equal(body.score, 100);
    assert.equal(body.gradeWithheld, null);
    assert.equal(body.completedModules, 2);
    assert.equal(body.totalModules, 2);
  });

  it('CONTROL: a pending row is not cut, and a failed row is not read as one', async () => {
    const pending = await get({ ...rowFor(PAID_CUT), status: 'pending', results: null, score: null });
    assert.equal(pending.status, 'queued'); // a pending row is queued (not "scanning": nothing says a worker has it)
    assert.equal(pending.partial, undefined);
    const failed = await get({ ...rowFor(PAID_CUT), status: 'failed' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.partial, null);
    assert.equal(failed.checked, 'full');
  });

  it('both branches answer through one function: the same cut reads the same from the row and from the Stripe metadata fallback', () => {
    const flat = (m) => Object.fromEntries(Object.entries(gv.gateMetadataParams(m)).map(([k, v]) => [k.replace(/^metadata\[|\]$/g, ''), v]));
    const fromMeta = gv.verdictFieldsOf(gv.engineMetaFromMetadata(flat(PAID_CUT.engineMeta)));
    const fromRow = gv.storedVerdictOf({ status: 'completed', score: null, results: rowFor(PAID_CUT).results });
    assert.equal(fromMeta.checked, fromRow.checked);
    assert.deepEqual({ ...fromMeta.partial, sentence: null }, { ...fromRow.partial, sentence: null });
    assert.equal(fromMeta.partial.sentence, fromRow.partial.sentence, 'the same sentence');
    const route = read('website/app/api/scan/status/route.ts');
    assert.match(route, /\.\.\.verdictFieldsOf\(storedMeta\),/);
    assert.match(route, /const verdict = storedVerdictOf\(\{ status: dbStatus, score: scan\.score, results \}\);/);
    assert.match(route, /score: gradeWithheld \? null : \(scan\.score \|\| 0\),/);
    // CONTROL: a full run is `full` from both.
    assert.equal(gv.verdictFieldsOf(null).checked, 'full');
    assert.equal(gv.storedVerdictOf({ status: 'completed', score: 100, results: rowFor(PAID_FULL).results }).checked, 'full');
  });

  it('the scan page shows the cut notice, which modules did not run, and rerun / refund via SUPPORT_EMAIL — and never "All Clear" for a cut row', async () => {
    const outcome = require('../website/app/lib/scan-outcome.ts');
    const body = await get(rowFor(PAID_CUT));
    const cut = outcome.cutOfResponse(body);
    assert.equal(cut.status, 'PARTIAL', 'the page derives its cut from the response the DB branch now returns');
    assert.equal(cut.sentence, gv.partialSentence(PAID_CUT));
    assert.equal(outcome.cutOfResponse(await get(rowFor(PAID_NOTHING))).status, 'NOT_CHECKED');
    assert.equal(outcome.cutOfResponse(await get(rowFor(PAID_FULL))), null, 'CONTROL: a full row is not cut, so the page says what it always said');

    const page = read('website/app/scan/status/page.tsx') + read('website/app/scan/status/ScanStatusPanels.tsx'); // the page and the panels it renders
    assert.match(page, /const notRun = cut \? \(scanResult\?\.engineMeta\?\.deferred \?\? \[\]\)\.map\(\(d\) => d\.module\) : \[\];/);
    assert.match(page, /Did not run: \{notRun\.slice\(0, NOT_RUN_LISTED\)\.join\(", "\)\}/);
    assert.match(page, /Rerun the scan, or contact\{" "\}\s*<a href=\{`mailto:\$\{SUPPORT_EMAIL\}`\}>/);
    assert.doesNotMatch(page, /for a refund/, 'no refund promise on the page: refunds are the owner\'s, at the discretion the refund policy states');
    assert.match(page, /headlineOf\(\{ totalIssues: scanResult\?\.totalIssues, clean, cut, ran:/, 'All Clear only without a cut'); // the headline is scan-state headlineOf over isClean (tests/scan-status-honest-states.test.js holds its truth table)
    assert.match(read('website/app/scan/status/scan-state.ts'), /if \(a\.cut\) return a\.cut\.status === "NOT_CHECKED" \? "Not Checked" : "Partial Scan";/, 'All Clear only without a cut');
    assert.doesNotMatch(page, /support@gatetest|Claude|Anthropic/, 'no address literal and no vendor name');
  });
});

describe('GT-3.12 part 2 — POST /api/v1/scan Idempotency-Key replay', () => {
  const handler = (prev) => loadRoute('website/app/api/v1/scan/route.ts', {
    '@/app/lib/api-key': {
      authenticateApiKey: async () => ({ ok: true, key: { id: 'k1', name: 'P', key_prefix: 'gt_live_x', tier_allowed: 'full', rate_limit_per_hour: 10 } }),
      checkRateLimit: async () => null,
      findIdempotentCall: async () => prev,
      recordApiCall: async () => {},
    },
    '@/app/lib/scan-executor': { runScan: async () => ({ status: 'complete', modules: [], totalIssues: 0, duration: 1 }), runScanDirect: async () => ({}) },
    '@/app/lib/slack-notifier': { notifyScanComplete: async () => {} },
  }).POST;
  const req = { headers: { get: (h) => (h === 'idempotency-key' ? 'k-1' : null) }, json: async () => ({ repo_url: 'https://github.com/o/r', tier: 'quick' }) };

  it('a replay never reads as a clean scan: it says not_checked and why, and totalIssues keeps its meaning', async () => {
    const res = await handler({ status_code: 200, issues_found: 0, tier: 'quick', repo_url: 'https://github.com/o/r', created_at: '2026-10-28T00:00:00Z' })(req);
    const body = await res.json();
    assert.equal(body.replayed, true);
    assert.equal(body.totalIssues, 0);
    assert.equal(body.checked, 'not_checked');
    assert.equal(body.partial, null);
    assert.match(body.note, /read checked and partial from the first response/);
  });

  it('CONTROL: with no previous call the same request runs the scan and answers the full payload', async () => {
    const res = await handler(null)(req);
    const body = await res.json();
    assert.equal(body.replayed, undefined);
    assert.equal(body.checked, 'full');
    assert.equal(body.status, 'complete');
  });

  it('both docs describe the replay', () => {
    assert.match(read('docs/api/v1.md'), /A replayed call \(same `Idempotency-Key` within 24 hours\) answers `replayed: true`/);
    assert.match(read('website/app/docs/api/page.tsx'), /A replayed\s+call answers <code>replayed: true<\/code>/);
  });
});
