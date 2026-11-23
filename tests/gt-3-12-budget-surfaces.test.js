'use strict';

/**
 * GT-3.12 part 1 — a scan the time budget cut short is reported as partial or
 * not checked on the paid route (/api/scan/run) and on the v1 API
 * (GET /api/v1/scans/:id), and a full run is unchanged.
 *
 * Every assertion is half of a control pair: the cut run reads partial or
 * not checked, and the full run beside it still reads full / passed. A test
 * that only showed the cut would also pass if the code marked every run cut.
 *
 * The surfaces are TypeScript route files that import through the app's path
 * aliases, so the logic they run is tested where it lives (gate-verdict.js,
 * scan-outcome.ts, correlator.js, the worker) and the route files are pinned
 * to call it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const gv = require('../website/app/lib/gate-verdict.js');
const { summariseLayer, correlate } = require('../website/app/lib/triage/correlator.js');
const { buildMarkdownComment } = require('../website/app/lib/github-callback.js');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
const { runFullEngine } = require('../website/app/lib/cli-engine-runner.js');

const canStripTypes = !!process.features.typescript;
const outcome = canStripTypes ? require('../website/app/lib/scan-outcome.ts') : null;
const ts = canStripTypes ? {} : { skip: 'runtime cannot require .ts (needs Node >= 22.18 type-stripping)' };

// A scan result as runScan returns it, with the engine's verdict in engineMeta.
const FULL = {
  status: 'complete',
  modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5 }],
  totalIssues: 0,
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
};
const CUT = {
  status: 'complete',
  modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0, duration: 5 }],
  totalIssues: 0,
  engineMeta: {
    gateStatus: 'PARTIAL',
    deferred: [{ module: 'security', reason: 'budget 240s exhausted' }],
    budget: { seconds: 240, intended: 4, ran: 3, deferredCount: 1 },
  },
};
const NOTHING = {
  status: 'complete',
  modules: [],
  totalIssues: 0,
  engineMeta: {
    gateStatus: 'NOT_CHECKED',
    deferred: [{ module: 'lint', reason: 'budget 240s exhausted' }],
    budget: { seconds: 240, intended: 4, ran: 0, deferredCount: 4 },
  },
};

describe('GT-3.12 — the one reading of a cut run (gate-verdict.js)', () => {
  it('a cut run reads partial / not_checked with the engine sentence; a full run reads full and null', () => {
    assert.equal(gv.checkedOf(CUT), 'partial');
    assert.equal(gv.checkedOf(NOTHING), 'not_checked');
    assert.equal(gv.checkedOf(FULL), 'full');

    const p = gv.partialSummaryOf(CUT);
    assert.deepEqual({ ...p, sentence: undefined }, { status: 'PARTIAL', ran: 3, intended: 4, deferred: 1, seconds: 240, sentence: undefined });
    assert.equal(p.sentence, gv.partialSentence(CUT), 'the sentence is the one every other surface prints, never a second wording');
    assert.match(p.sentence, /Partial: 3 of 4 modules ran/);
    assert.equal(gv.partialSummaryOf(NOTHING).status, 'NOT_CHECKED');
    assert.match(gv.partialSummaryOf(NOTHING).sentence, /Not checked/);
    assert.equal(gv.partialSummaryOf(FULL), null);
  });

  it('budgetMetaOf carries gateStatus, deferred and budget for a cut run, and is null (not "passed") when there was no verdict', () => {
    assert.deepEqual(gv.budgetMetaOf(CUT), CUT.engineMeta);
    assert.deepEqual(gv.budgetMetaOf(FULL), { gateStatus: 'PASSED', deferred: [], budget: null });
    assert.equal(gv.budgetMetaOf({ modules: [], totalIssues: 0 }), null);
    assert.equal(gv.budgetMetaOf(null), null);
  });

  it('telemetry records the engine verdict, not the issue count', () => {
    assert.equal(gv.telemetryGateStatus(CUT), 'PARTIAL', 'a cut run with no findings was recorded PASSED before GT-3.12');
    assert.equal(gv.telemetryGateStatus(NOTHING), 'NOT_CHECKED');
    // CONTROL: the verdict the engine gave wins in both directions.
    assert.equal(gv.telemetryGateStatus(FULL), 'PASSED');
    assert.equal(gv.telemetryGateStatus({ ...FULL, totalIssues: 7 }), 'PASSED', 'warnings-only findings are not a BLOCKED gate');
    assert.equal(gv.telemetryGateStatus({ ...FULL, totalIssues: 1, engineMeta: { gateStatus: 'BLOCKED' } }), 'BLOCKED');
    // No engine verdict (in-memory fallback): the issue count is the only signal left; an error is never PASSED.
    assert.equal(gv.telemetryGateStatus({ modules: [], totalIssues: 0 }), 'PASSED');
    assert.equal(gv.telemetryGateStatus({ modules: [], totalIssues: 2 }), 'BLOCKED');
    assert.equal(gv.telemetryGateStatus({ ...FULL, error: 'boom' }), 'BLOCKED');
  });

  it('the stored paid result keeps saying it was cut: metadata round-trips to the same partial; a full or pre-GT-3.12 result stays uncut', () => {
    const flat = (engineMeta) => Object.fromEntries(Object.entries(gv.gateMetadataParams(engineMeta)).map(([k, v]) => [k.replace(/^metadata\[|\]$/g, ''), v]));
    const stored = flat(CUT.engineMeta);
    assert.equal(stored.gate_status, 'PARTIAL');
    const replay = { engineMeta: gv.engineMetaFromMetadata(stored) };
    assert.deepEqual(gv.partialSummaryOf(replay), gv.partialSummaryOf(CUT));
    assert.equal(gv.checkedOf(replay), 'partial');

    assert.equal(gv.checkedOf({ engineMeta: gv.engineMetaFromMetadata(flat(NOTHING.engineMeta)) }), 'not_checked');
    // CONTROL
    assert.equal(gv.checkedOf({ engineMeta: gv.engineMetaFromMetadata(flat(FULL.engineMeta)) }), 'full');
    assert.deepEqual(gv.gateMetadataParams(undefined), {});
    assert.equal(gv.engineMetaFromMetadata({ scan_status: 'complete', total_issues: '0' }), null, 'a result stored before GT-3.12 is not claimed to be cut');
    assert.equal(gv.checkedOf({ engineMeta: gv.engineMetaFromMetadata({}) }), 'full');
  });
});

describe('GT-3.12 — the real engine, end to end (budget -> engineMeta -> partial)', () => {
  const FIXTURE = [
    { path: 'README.md', content: '# project\n' },
    { path: 'src/index.js', content: 'module.exports = function add(a, b) { return a + b; };\n' },
  ];

  it('an exhausted budget gives not_checked with the sentence; a generous one gives full', async () => {
    const cut = await runFullEngine({ suite: 'quick', fileContents: FIXTURE, deadlineMs: Date.now() - 1 });
    assert.equal(gv.checkedOf(cut), 'not_checked');
    assert.equal(gv.partialSummaryOf(cut).status, 'NOT_CHECKED');
    assert.equal(gv.telemetryGateStatus(cut), 'NOT_CHECKED');
    assert.deepEqual(Object.keys(gv.budgetMetaOf(cut)).sort(), ['budget', 'deferred', 'gateStatus']);

    const full = await runFullEngine({ suite: 'quick', fileContents: FIXTURE, deadlineMs: Date.now() + 120_000 });
    assert.equal(gv.checkedOf(full), 'full');
    assert.equal(gv.partialSummaryOf(full), null);
    assert.notEqual(gv.telemetryGateStatus(full), 'NOT_CHECKED');
  });
});

describe('GT-3.12 — GET /api/v1/scans/:id: the api-host job stores the verdict the route reads', () => {
  function queueStore(job) {
    const calls = { markDone: [] };
    return {
      calls,
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => job,
      markDone: async (id, result) => { calls.markDone.push({ id, result }); return { updated: true, stale: false }; },
      markFailed: async () => ({ updated: true, stale: false }),
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
  }
  const job = () => ({ id: 7, event_id: 'scn_x', repository: 'api', attempts: 1, host: 'api', triggered_by: 'api_key:k1', metadata: { url: 'https://github.com/alice/webapp' } });

  async function storedFor(scanResult) {
    const qs = queueStore(job());
    let opts;
    await runWorkerTick({ sql: () => [], queueStore: qs, runScan: async (_u, _t, o) => { opts = o; return scanResult; }, sendCallback: async () => {} });
    assert.equal(Boolean(opts && 'enforceBudget' in opts), false, 'no per-caller budget flag: the engine always stops at its budget');
    assert.equal(qs.calls.markDone.length, 1);
    return qs.calls.markDone[0].result;
  }

  it('a cut run is stored with its engineMeta and the route reads it as partial; a full run reads full', async () => {
    const storedCut = await storedFor(CUT);
    assert.equal(gv.checkedOf(storedCut), 'partial');
    assert.equal(gv.partialSummaryOf(storedCut).sentence, gv.partialSentence(CUT));

    const storedNothing = await storedFor(NOTHING);
    assert.equal(gv.checkedOf(storedNothing), 'not_checked');

    // CONTROL
    const storedFull = await storedFor(FULL);
    assert.equal(gv.checkedOf(storedFull), 'full');
    assert.equal(gv.partialSummaryOf(storedFull), null);
  });

  it('the route returns checked + partial on completed, withholds healthScore when cut, and answers not_checked for a not_checked row', () => {
    const route = read('website/app/api/v1/scans/[id]/route.ts');
    assert.match(route, /response\.checked = checkedOf\(result\);/);
    assert.match(route, /response\.partial = partialSummaryOf\(result\);/);
    assert.match(route, /typeof result\.healthScore === "number" && response\.partial === null/, 'no grade for a cut run');
    assert.match(route, /response\.checked = "not_checked";\s+response\.partial = null;/);
    // The fields are additive: the original ones are all still there.
    for (const field of ['response.summary =', 'response.findings =', 'response.completedAt =']) assert.ok(route.includes(field), field);
  });

  it('scan-executor keeps engineMeta in the stored ScanResult (it was dropped, so nothing stored could ever be partial)', () => {
    const exec = read('website/app/lib/scan-executor.ts');
    assert.equal((exec.match(/rootCause, engineMeta \} = await runEngineForTier/g) || []).length, 2);
    assert.equal((exec.match(/^\s+engineMeta,$/gm) || []).length, 3, 'github, gitlab and (part 2) direct returns');
  });

  it('a NOT_CHECKED engine run is returned as it is, not replaced by the in-memory fallback', () => {
    const dispatch = read('website/app/lib/scan-engine-dispatch.ts');
    assert.match(dispatch, /cliResult\.modules\.length === 0 && cliResult\.engineMeta\?\.gateStatus === "NOT_CHECKED"/);
    assert.match(dispatch, /cliResult\.modules\.length > 0 \|\| budgetNotChecked/);
    // CONTROL: any other empty result (a crash, an unwritable workspace) is NOT CHECKED with a reason (engine:crashed,
    // retried by the queue). It no longer falls back to the in-memory runTier: that ran the same input on the web
    // heap (KI 221), and a different engine's pass must never replace a run that did not finish.
    assert.match(dispatch, /returned 0 modules for .*\n.*return engineNotChecked\("engine:crashed"/);
    assert.doesNotMatch(dispatch.slice(dispatch.indexOf('if (cliEnabled) {'), dispatch.indexOf('const fallback = await runTier')), /runTier\(/);
  });
});

describe('GT-3.12 — /api/scan/run: response, stored result, telemetry', () => {
  const run = read('website/app/api/scan/run/route.ts');

  it('the response carries engineMeta, partial and checked; the route enforces the budget', () => {
    assert.match(run, /engineMeta: budgetMetaOf\(result\),\s+partial: partialSummaryOf\(result\),\s+checked: checkedOf\(result\),/);
    assert.doesNotMatch(run, /enforceBudget/, 'the flag is gone; the budget is always on');
  });

  it('the stored result (Stripe metadata) and its cached replay carry the verdict', () => {
    assert.match(run, /\.\.\.gateMetadataParams\(result\.engineMeta, result\.modules\),/);
    assert.match(run, /const replayMeta = engineMetaFromMetadata\(pi\.metadata\);/);
    assert.match(run, /partial: partialSummaryOf\(\{ engineMeta: replayMeta \}\),\s+checked: checkedOf\(\{ engineMeta: replayMeta \}\),/);
    const status = read('website/app/api/scan/status/route.ts');
    assert.match(status, /const storedMeta = engineMetaFromMetadata\(piMeta\);/);
    assert.match(status, /\.\.\.verdictFieldsOf\(storedMeta\),/, 'the metadata fallback reads the verdict through the one function the DB branch also uses');
  });

  it('telemetry no longer derives PASSED/BLOCKED from the issue count', () => {
    assert.match(run, /gateStatus: telemetryGateStatus\(result\),/);
    assert.doesNotMatch(run, /totalIssues === 0 && !result\.error \? "PASSED" : "BLOCKED"/);
  });

  it('the Gluecron callback is handed the whole result, so its own partial rendering sees engineMeta', () => {
    assert.match(run, /scanResult: result,/);
    const cb = require('../website/app/lib/gluecron-callback.js');
    assert.equal(typeof cb.sendGluecronCallback, 'function');
  });
});

describe('GT-3.12 — consumers of /api/scan/run never read a cut run as passed', () => {
  // The body /api/scan/run returns for each case.
  const body = (r, extra = {}) => ({
    status: 'complete',
    modules: r.modules,
    totalIssues: r.totalIssues,
    duration: 12,
    partial: gv.partialSummaryOf(r),
    checked: gv.checkedOf(r),
    ...extra,
  });

  it('scan-outcome: a cut run with no findings is "partial", never "passed"; the full run beside it is unchanged', { ...ts }, () => {
    const o = outcome.classifyScanResponse(true, 200, body(CUT));
    assert.equal(o.kind, 'partial');
    assert.equal(o.cut.status, 'PARTIAL');
    const line = outcome.gateLine(o, 12);
    assert.doesNotMatch(line, /PASSED/);
    assert.match(line, /^GATE: PARTIAL — 1 modules ran, 12ms/);
    assert.ok(line.includes(gv.partialSentence(CUT)), 'the engine sentence, not a second one');

    // CONTROL: the same body shape from a full run.
    const f = outcome.classifyScanResponse(true, 200, body(FULL));
    assert.equal(f.kind, 'passed');
    assert.equal(f.cut, null);
    assert.match(outcome.gateLine(f, 12), /^GATE: PASSED — 1 modules, 12ms$/);
  });

  it('scan-outcome: a run that started nothing is "not checked" (not a failure, not a pass); issues from the modules that ran stay "issues"', { ...ts }, () => {
    const n = outcome.classifyScanResponse(true, 200, body(NOTHING));
    assert.equal(n.kind, 'partial');
    assert.equal(n.cut.status, 'NOT_CHECKED');
    assert.match(outcome.gateLine(n, 5), /^GATE: NOT CHECKED — 0 modules ran/);
    // CONTROL: zero modules with no cut is still the failure it always was.
    assert.equal(outcome.classifyScanResponse(true, 200, { status: 'complete', modules: [], totalIssues: 0 }).kind, 'failed');

    const withIssues = outcome.classifyScanResponse(true, 200, body({ ...CUT, totalIssues: 2 }));
    assert.equal(withIssues.kind, 'issues');
    assert.ok(outcome.gateLine(withIssues, 9).includes(gv.partialSentence(CUT)), 'issues found on a cut run still say it was cut');
    assert.match(outcome.gateLine(withIssues, 9), /^GATE: 2 ISSUES/);
  });

  it('GT-F.94: the replay of a crash-only paid scan is "partial", never "passed"; the clean replay beside it is "passed"', { ...ts }, () => {
    const flat = (params) => Object.fromEntries(Object.entries(params).map(([k, v]) => [k.replace(/^metadata\[|\]$/g, ''), v]));
    const replay = (params) => {
      const meta = gv.engineMetaFromMetadata(flat(params));
      const f = gv.verdictFieldsOf(meta);
      return { status: 'complete', cached: true, modules: [], totalIssues: 0, partial: f.partial, checked: f.checked };
    };
    const crashed = [{ name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: boom' }, { name: 'lint', status: 'passed', checks: 1, issues: 0 }];
    const o = outcome.classifyScanResponse(true, 200, replay(gv.gateMetadataParams({ gateStatus: 'BLOCKED', deferred: [], budget: null }, crashed)));
    assert.equal(o.kind, 'partial');
    assert.match(outcome.gateLine(o, 5), /^GATE: PARTIAL/);
    const clean = outcome.classifyScanResponse(true, 200, replay(gv.gateMetadataParams({ gateStatus: 'PASSED', deferred: [], budget: null }, [crashed[1]])));
    assert.equal(clean.kind, 'passed');
  });

  it('scan-outcome: cutOfResponse reads the server fields only', { ...ts }, () => {
    assert.equal(outcome.cutOfResponse(body(FULL)), null);
    assert.equal(outcome.cutOfResponse({ status: 'complete' }), null, 'a replay stored before GT-3.12 has no claim of being cut');
    assert.equal(outcome.cutOfResponse(null), null);
    assert.deepEqual(outcome.cutOfResponse({ checked: 'partial' }), { status: 'PARTIAL', sentence: null });
    assert.equal(outcome.cutOfResponse(body(CUT)).sentence, gv.partialSentence(CUT));
  });

  it('triage: a cut source layer is "not checked" (ok false, with the sentence), a full one is healthy', () => {
    const layer = (r) => summariseLayer(body(r), { source: 'source' });
    const cut = layer(CUT);
    assert.equal(cut.ok, false);
    assert.equal(cut.error, gv.partialSentence(CUT));
    // CONTROL
    const full = layer(FULL);
    assert.equal(full.ok, true);
    assert.equal(full.error, undefined);
  });

  it('triage: correlate() never says "all clean" when a layer was cut — it names the layer and reuses the sentence', () => {
    const layer = (r) => summariseLayer(body(r), { source: 'source' });
    const clean = (name) => ({ ok: true, totalIssues: 0, failedModules: 0, topFindings: [], name });
    const sentence = gv.partialSentence(CUT);

    // The review repro: source cut, server and browser clean.
    const cutV = correlate({ source: layer(CUT), server: clean('server'), browser: clean('browser') });
    assert.doesNotMatch(cutV.headline, /No issues detected/);
    assert.doesNotMatch(cutV.recommendedNext, /system is green/i);
    assert.notEqual(cutV.confidence, 'high');
    assert.match(cutV.headline, /source layer was not checked in full/);
    assert.ok(cutV.rationale.includes(sentence), 'the one partial sentence, not a second wording');

    // Same through the NOT_CHECKED state and when the cut layer is the server.
    const nc = correlate({ source: layer(NOTHING), server: clean('server'), browser: clean('browser') });
    assert.match(nc.headline, /source layer was not checked in full/);
    assert.ok(nc.rationale.includes(gv.partialSentence(NOTHING)));
    const srv = correlate({ source: clean('source'), server: layer(CUT), browser: clean('browser') });
    assert.match(srv.headline, /server layer was not checked in full/);

    // CONTROL: every layer checked in full and clean is unchanged — still the all-clear.
    const fullV = correlate({ source: layer(FULL), server: clean('server'), browser: clean('browser') });
    assert.equal(fullV.confidence, 'high');
    assert.match(fullV.headline, /No issues detected across source, server, or browser layers/);
    assert.equal(fullV.recommendedNext, 'Nothing to triage — system is green.');
  });

  it('triage: a layer that was not checked is never called "clean" by the rules that read the other layers', () => {
    const layer = (r) => summariseLayer(body(r), { source: 'source' });
    const ok0 = { ok: true, totalIssues: 0, failedModules: 0, topFindings: [] };
    const runtime = { ok: true, totalIssues: 1, failedModules: 0, topFindings: [{ module: 'runtimeErrors', severity: 'error', detail: 'Uncaught TypeError in bundle' }] };
    // Rule 3 ("browser runtime errors but source HEAD is clean"): needs a source layer that was checked.
    assert.equal(correlate({ source: ok0, server: ok0, browser: runtime }).layer, 'build');
    const cutSource = correlate({ source: layer(CUT), server: ok0, browser: runtime });
    assert.notEqual(cutSource.layer, 'build');
    assert.doesNotMatch(cutSource.headline, /source HEAD is clean/);
    // Rule 5 ("source and browser layers are clean"): same.
    const hdr = { ok: true, totalIssues: 1, failedModules: 0, topFindings: [{ module: 'headers', severity: 'error', detail: 'missing content-security-policy' }] };
    assert.match(correlate({ source: ok0, server: hdr, browser: ok0 }).headline, /misconfigured/);
    assert.doesNotMatch(correlate({ source: layer(CUT), server: hdr, browser: ok0 }).headline, /misconfigured/);
  });

  it('the watch tick keeps the previous last_issue_count on a cut run and stores this run\'s count on a full one (source pin)', () => {
    const tick = read('website/app/api/watches/tick/route.ts');
    assert.match(tick, /function keptIssueCount\(result: ScanResult, previous: number \| null\): number \| null \{\s+return result\.cut \? previous : result\.totalIssues;/);
    assert.equal((tick.match(/last_issue_count = \$\{keptIssueCount\(result, watch\.last_issue_count\)\}/g) || []).length, 2, 'both UPDATE watches paths');
    assert.doesNotMatch(tick, /last_issue_count = \$\{result\.totalIssues\}/, 'no path stores a cut run\'s count');
    // The scan calls moved to the bounded-call lib (watch tick timeouts, 2026-11-14).
    const calls = read('website/app/lib/watch-tick-calls.js');
    assert.match(calls, /cut: cutRun,/);
    assert.match(calls, /cut: false,/, 'the server probe is never cut');
  });

  it('github-callback: a cut run never says "Passed"; a full run still says "All checks passed"', () => {
    const run = (status) => buildMarkdownComment('o/r', 'abc1234def', {
      ...FULL,
      engineMeta: status === 'PARTIAL' ? CUT.engineMeta : status === 'NOT_CHECKED' ? NOTHING.engineMeta : FULL.engineMeta,
    }, null, 'strict');
    const head = (md) => md.split('\n')[0];
    assert.match(head(run('PARTIAL')), /Partial scan, not a pass — 3 of 4 modules ran, 1 not checked \(time budget\)/);
    assert.doesNotMatch(head(run('PARTIAL')), /Passed/);
    assert.match(head(run('NOT_CHECKED')), /Not checked/);
    assert.match(head(run('FULL')), /All checks passed/);
    // gluecron-callback carries the partial sentence and never the word "Passed" for a cut run.
    assert.doesNotMatch(read('website/app/lib/gluecron-callback.js'), /Passed — partial/);
  });

  it('the scan page gives a partial scan its next step: rerun, or the support address read from SUPPORT_EMAIL (no refund promise: refunds belong to the owner)', () => {
    const page = read('website/app/scan/status/page.tsx') + read('website/app/scan/status/ScanStatusPanels.tsx'); // the page and the panels it renders
    assert.match(page, /<a className="underline" href=\{`mailto:\$\{SUPPORT_EMAIL\}`\}>\{SUPPORT_EMAIL\}<\/a>/);
    // It sits inside the cut notice, so a full run never shows it.
    assert.match(page, /\{cut && \(\s+<div role="status"[\s\S]*?Rerun the scan, or contact[\s\S]*?<\/div>\s+\)\}/);
    assert.doesNotMatch(page.match(/\{cut && \([\s\S]*?\n          \)\}/)[0], /refund|credit|money back|free re-?run/i, 'no refund promise (pricing and refunds are the owner\'s)');
    assert.doesNotMatch(page, /support@gatetest/, 'no address literal on the page');
  });

  it('the scan page, admin Repo Scan tab, watchdog, fleet and watch tick read the cut (source pins; the logic they call is tested above)', () => {
    const page = read('website/app/scan/status/page.tsx') + read('website/app/scan/status/ScanStatusPanels.tsx'); // the page and the panels it renders
    assert.match(page, /const cut = isComplete \? cutOfResponse\(scanResult\) : null;/);
    assert.match(page, /headlineOf\(\{ totalIssues: scanResult\?\.totalIssues, clean, cut, ran:/, 'no "All Clear" on a cut run'); // the headline is scan-state headlineOf over isClean (tests/scan-status-honest-states.test.js holds its truth table)
    assert.match(read('website/app/scan/status/scan-state.ts'), /if \(a\.cut\) return a\.cut\.status === "NOT_CHECKED" \? "Not Checked" : "Partial Scan";/, 'no "All Clear" on a cut run');
    assert.match(page, /\(scanResult\?\.totalIssues \|\| 0\) === 0 && !cut/, 'no green "passed all checks" card or "Clean across" upsell on a cut run');
    assert.match(page, /\{cut && \(\s+<div role="status"[^>]*>\s+<p className="font-semibold">\{cut\.status === "NOT_CHECKED" \? "Not checked" : "Partial scan"\} — not a pass<\/p>\s+\{cut\.sentence && <p className="mt-1">\{cut\.sentence\}<\/p>\}/, 'the engine sentence is printed under the headline');

    const tab = read('website/app/admin/tabs/RepoScanTab.tsx');
    assert.match(tab, /cutOfResponse\(result\)/);
    assert.match(tab, /cut \? \{ cls: "warn", word: cutWord \} : \{ cls: "ok", word: "PASSED" \}/);

    const dog = read('website/app/admin/tabs/WatchdogPanel.tsx');
    assert.match(dog, /const cut = cutOfResponse\(scanData\);/);
    // The row drawing is WatchdogRepoRow.tsx: a cut run with no findings is "not checked" (a ring and its
    // words), and that branch comes BEFORE the "No issues found" pass, so a cut run is never read as a pass.
    const row = read('website/app/admin/tabs/WatchdogRepoRow.tsx');
    assert.match(row, /state\.issues === 0 && state\.notChecked\) return <StatusLabel kind="notrun">\{state\.notChecked\}<\/StatusLabel>/);
    assert.ok(row.indexOf('state.notChecked)') < row.indexOf('No issues found'), 'the not-checked branch precedes the pass');

    const fleet = read('website/app/api/scan/fleet/route.ts');
    assert.match(fleet, /data\.checked === "partial" \|\| data\.checked === "not_checked"[\s\S]*?score: null,\s+grade: "\?",/, 'no score and no grade for a cut run');

    const calls = read('website/app/lib/watch-tick-calls.js');
    assert.match(calls, /\(cutRun \? 'unknown' : 'healthy'\)/);
  });

  it('LiveScanTerminal badges a cut run PARTIAL / NOT CHECKED, never PASSED', () => {
    const term = read('website/app/components/LiveScanTerminal.tsx');
    assert.match(term, /outcome === "partial" \? \(notCheckedAll \? "NOT CHECKED" : "PARTIAL"\)/);
    assert.match(term, /setNotCheckedAll\(result\.cut\?\.status === "NOT_CHECKED"\);/);
  });
});

describe('GT-3.12 — v1 is documented where v1 is documented', () => {
  it('docs/api/v1.md and the docs page describe `checked` and `partial` for GET /api/v1/scans/:id', () => {
    const md = read('docs/api/v1.md');
    const page = read('website/app/docs/api/page.tsx');
    for (const [name, src] of [['docs/api/v1.md', md], ['docs/api page', page]]) {
      assert.match(src, /not_checked/, name);
      assert.match(src, /partial/, name);
    }
    assert.match(md, /`"full"` \\\| `"partial"` \\\| `"not_checked"`/, 'the three states, in the markdown table');
    assert.match(page, /full \| partial \| not_checked/, 'the three states, on the docs page');
    assert.match(md, /`healthScore` is absent from a scan response today: no run stores one yet/);
    assert.match(md, /An old client reads a cut run as clean\./);
    assert.match(md, /Read `checked` \(and `partial\.sentence`\) before treating an empty list as a pass/);
    assert.match(page, /<code>healthScore<\/code> is absent from a scan response today: no run stores one yet/);
    assert.match(page, /cannot tell a partial or not-checked scan from a clean one/);
    assert.doesNotMatch(md + page, /carries no\s+(<code>)?`?healthScore/, 'the "withheld" wording is gone');
  });

  it('the comments that said the api-host job is not time-boxed are gone', () => {
    for (const rel of ['website/app/lib/scan-worker.js', 'website/app/lib/scan-queue-store.js', 'website/app/lib/cli-engine-runner.js']) {
      const src = read(rel);
      assert.doesNotMatch(src, /not time-boxed|stays unbounded|does not yet — GET|No enforceBudget here/, rel);
    }
  });
});
