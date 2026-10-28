// =============================================================================
// GT-F.94 — a hosted scan where a module crashed and no finding was produced is
// PARTIAL, never "Passed" (Doctrine #1: a pass from an incomplete run never
// wears the green tick).
// =============================================================================
// The defect (review of PR 7332, found on main): `computeGateVerdict` and
// `countBlocking` read the findings registry, and a crash leaves it empty, so a
// crash-only scan got a `success` commit status and an "All checks passed"
// headline. The engine's own gate reads BLOCKED for the crash; the registry
// does not. The fix routes the `crashed` stamp (cli-engine-runner.js) into the
// SAME cut state a time budget produces (gate-verdict.js): headline "Partial
// scan, not a pass", no grade, and the cut path's commit-status convention.
//
// Forbidden #25: we never block a customer for our own failure, so the crash is
// NOT a red status. The convention is the budget cut's (github-callback.js
// toCommitState + partialDescription; gluecron-callback.js): state stays
// `success` ("passed" for Gluecron), the DESCRIPTION says partial.
//
// Control pairs (Doctrine #3):
//   crash, no findings           -> partial headline, no grade | clean scan -> Passed with its grade
//   crash, no findings           -> success + "Partial —"      | findings-blocked scan -> Blocked, unchanged
//   crash + new blocking finding -> Blocked, lists the crash   | same finding, no crash -> Blocked, no crash line
//   module failed on findings    -> not a crash, no cut        | module that threw       -> cut
// Real `runFullEngine` output (a two-file scan carries a few warnings, none
// blocking), one module (syntax) forced to throw: nothing is
// hand-built except the diff attribution the queue worker adds (`inDiff`).
// =============================================================================

const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const lib = (f) => path.join(ROOT, 'website', 'app', 'lib', f);
const callback = require(lib('github-callback.js'));
const gluecron = require(lib('gluecron-callback.js'));
const verdict = require(lib('gate-verdict.js'));
const engineRunner = require(lib('cli-engine-runner.js'));
const syntaxModule = require(path.join(ROOT, 'src', 'modules', 'syntax.js'));

const SHA = 'b'.repeat(40);
const CLEAN = 'module.exports = 1;\n';
const BAD = 'const aws = "AKIAIOSFODNN7EXAMPLE1";\nconst k = "sk_live_4eC39HqLyjWDarjtT1zdp7dc";\nmodule.exports = 1;\n';

async function realScan({ source, throws = false, newOnLine = null }) {
  const original = syntaxModule.prototype.run;
  if (throws) syntaxModule.prototype.run = async function run() { throw new Error('boom from syntax'); };
  let res;
  try {
    res = await engineRunner.runFullEngine({
      fileContents: [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}' }, { path: 'src/a.js', content: source }],
      suite: 'full',
      workspaceParent: makeTempDir('gt-f94-real-'),
    });
  } finally {
    syntaxModule.prototype.run = original;
  }
  const findings = res.findings.map((f) => ({
    ...f,
    inDiff: newOnLine !== null && f.file === 'src/a.js' && f.line === newOnLine,
    inChangedFile: f.file === 'src/a.js',
  }));
  return { ...res, status: 'complete', findings, changedFiles: 1 };
}

// An in-memory GitHub that records the commit status and the comment, and
// serves a `.gatetest.json` of the requested mode.
function fakeGitHub(mode) {
  const state = { statuses: [], comments: [] };
  state.fetchImpl = async (url, init = {}) => {
    const p = new URL(url).pathname;
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    let status = 200;
    let data = {};
    if (/\/contents\/\.gatetest\.json$/.test(p)) {
      if (mode === 'strict') data = { encoding: 'base64', content: Buffer.from(JSON.stringify({ mode: 'strict' })).toString('base64') };
      else status = 404;
    } else if (/\/statuses\//.test(p)) { state.statuses.push(body); status = 201; }
    else if (method === 'GET' && /\/issues\/\d+\/comments$/.test(p)) data = state.comments;
    else if (method === 'POST' && /\/issues\/\d+\/comments$/.test(p)) { state.comments.push({ id: 1, body: body.body, user: { type: 'Bot' } }); status = 201; }
    else if (/\/user$/.test(p)) status = 403;
    return { status, ok: status >= 200 && status < 300, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return state;
}

async function post(scanResult, mode) {
  const gh = fakeGitHub(mode);
  await callback.sendGithubCallback({
    repository: 'alice/webapp', sha: SHA, pullRequestNumber: 7, scanResult,
    token: 'ghs_install', env: {}, fetchImpl: gh.fetchImpl, repoVisibility: 'private',
  });
  assert.strictEqual(gh.statuses.length, 1, 'one commit status');
  assert.strictEqual(gh.comments.length, 1, 'one full comment');
  return { status: gh.statuses[0], body: gh.comments[0].body, headline: gh.comments[0].body.split('\n')[0] };
}

describe('GT-F.94 hosted scans: a crash is partial, never Passed', () => {
  let clean; let crashOnly; let blocked; let crashAndBlocked;
  before(async () => {
    clean = await realScan({ source: CLEAN });
    crashOnly = await realScan({ source: CLEAN, throws: true });
    blocked = await realScan({ source: BAD, newOnLine: 2 });
    crashAndBlocked = await realScan({ source: BAD, newOnLine: 2, throws: true });
  });

  it('the real inputs are what the test says they are', () => {
    assert.strictEqual(clean.engineMeta.gateStatus, 'PASSED');
    assert.strictEqual(crashOnly.findings.filter((f) => f.blocking === true).length, 0, 'a crash alone leaves no blocking finding in the registry');
    assert.strictEqual(crashOnly.engineMeta.gateStatus, 'BLOCKED', 'the engine itself reads the crash as BLOCKED; the registry does not');
    assert.match(crashOnly.modules.find((m) => m.name === 'syntax').crashed, /boom from syntax/);
    assert.ok(blocked.findings.some((f) => f.blocking === true && f.inDiff === true), 'a real blocking finding in the diff');
    assert.strictEqual(blocked.modules.filter((m) => m.crashed).length, 0);
  });

  describe('crash, no findings (advisory and strict)', () => {
    for (const mode of ['advisory', 'strict']) {
      it(`${mode}: headline says partial, not Passed, and carries no grade; the status stays success with a partial description (Forbidden #25)`, async () => {
        const r = await post(crashOnly, mode);
        assert.match(r.headline, /Partial scan, not a pass — 1 of \d+ modules did not complete/);
        assert.doesNotMatch(r.headline, /Passed|All checks passed/i);
        assert.doesNotMatch(r.body, /All checks passed/);
        assert.match(r.body, /Did not complete:\*\* `syntax`/);
        // The cut path's convention: success state, words in the description; never red.
        assert.strictEqual(r.status.state, 'success', 'we never block a customer for our own crash');
        assert.match(r.status.description, /^Partial — \d+ of \d+ modules completed, (\d+ issues, none blocking; )?1 did not complete/);
        assert.doesNotMatch(r.status.description, /passed/i);
      });
    }

    it('the verdict carries the cut, the grade is withheld, and the stored score is null', () => {
      const v = verdict.computeGateVerdict(crashOnly, 'strict');
      assert.strictEqual(v.state, 'success');
      assert.strictEqual(v.partial, 'PARTIAL');
      assert.deepStrictEqual(v.cut.crashed, ['syntax']);
      assert.strictEqual(v.cut.byBudget, false);
      assert.match(v.reason, /^◐ Partial: \d+ of \d+ modules completed; 1 did not complete \(`syntax`\) — this is not a pass\./);
      assert.strictEqual(verdict.gradeWithheldOf(crashOnly), 'PARTIAL');
      assert.strictEqual(verdict.scoreForStorage(crashOnly), null);
      assert.strictEqual(verdict.checkedOf(crashOnly), 'partial');
      const summary = verdict.partialSummaryOf(crashOnly);
      assert.strictEqual(summary.status, 'PARTIAL');
      assert.deepStrictEqual(summary.crashed, ['syntax']);
      assert.match(summary.sentence, /not a pass/);
      assert.match(verdict.ungradedLine(crashOnly), /not a pass/);
    });

    it('Gluecron: status stays "passed" (its contract) and the summary says partial', () => {
      const p = gluecron.buildGluecronPayload({ repository: 'alice/webapp', sha: SHA, scanResult: crashOnly });
      assert.strictEqual(p.status, 'passed');
      assert.match(p.summary, /Partial: \d+ of \d+ modules completed; 1 did not complete/);
      assert.doesNotMatch(p.summary, /modules passed/);
      assert.match(p.summary, /none blocking/, 'the findings of the modules that ran are still counted');
    });

    it('a crash is not a budget cut: storage adds no deferred module and the public comment steps aside', () => {
      assert.deepStrictEqual(verdict.deferredModulesForStorage(crashOnly), []);
      assert.strictEqual(callback.planPublicPrComment('alice/webapp', SHA, crashOnly, 'https://gatetest.io/scan/status', 'advisory'), null);
    });
  });

  describe('CONTROL: a scan with nothing blocking and no crash still gives Passed, with its grade', () => {
    // A real two-file hosted scan always carries a few warnings; they are the
    // same warnings the crash-only scan above carries, so the pair differs in
    // the crash and nothing else.
    it('strict: "Passed — N findings, none blocking", a success status that says no cut', async () => {
      const r = await post(clean, 'strict');
      assert.match(r.headline, new RegExp(`GateTest — Passed — ${clean.totalIssues} findings, none blocking`));
      assert.doesNotMatch(r.body, /Did not complete/);
      assert.strictEqual(r.status.state, 'success');
      assert.match(r.status.description, new RegExp(`^${clean.totalIssues} issues found across`));
      assert.doesNotMatch(r.status.description, /Partial|Not checked/);
    });
    it('advisory: the advisory headline, never a partial one', async () => {
      const r = await post(clean, 'advisory');
      assert.match(r.headline, new RegExp(`GateTest — ${clean.totalIssues} findings \\(advisory\\)`));
      assert.doesNotMatch(r.headline, /Partial|Not checked/);
    });
    it('a hand-built scan with zero findings: "All checks passed" and "All N modules passed"', async () => {
      const zero = { status: 'complete', totalIssues: 0, duration: 1, engine: 'cli', findings: [], findingSummary: {}, changedFiles: 0, engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null }, modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0 }, { name: 'syntax', status: 'passed', checks: 2, issues: 0 }] };
      const r = await post(zero, 'strict');
      assert.match(r.headline, /All checks passed/);
      assert.match(r.status.description, /^All 2 modules passed — 0 issues found/);
      assert.strictEqual(verdict.gradeWithheldOf(zero), null);
      assert.strictEqual(verdict.scoreForStorage(zero), 100);
      // the one-module-crashed twin of the same scan is partial
      const crashed = { ...zero, modules: [zero.modules[0], { name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: x' }] };
      assert.strictEqual(verdict.scoreForStorage(crashed), null);
      assert.match((await post(crashed, 'strict')).headline, /Partial scan, not a pass — 1 of 2 modules did not complete/);
    });
    it('no cut, grade not withheld, score stored, Gluecron says passed without a partial sentence', () => {
      const v = verdict.computeGateVerdict(clean, 'strict');
      assert.strictEqual(v.cut, null);
      assert.strictEqual(v.partial, null);
      assert.strictEqual(verdict.gradeWithheldOf(clean), null);
      assert.ok(verdict.scoreForStorage(clean) !== null);
      assert.strictEqual(verdict.checkedOf(clean), 'full');
      const p = gluecron.buildGluecronPayload({ repository: 'alice/webapp', sha: SHA, scanResult: clean });
      assert.strictEqual(p.status, 'passed');
      assert.match(p.summary, /none blocking/);
      assert.doesNotMatch(p.summary, /Partial|not a pass/);
    });
  });

  describe('CONTROL: a findings-blocked scan is Blocked, unchanged', () => {
    it('strict: red status naming the blocking finding, blocking headline, no crash line', async () => {
      const r = await post(blocked, 'strict');
      assert.strictEqual(r.status.state, 'failure');
      assert.match(r.status.description, /^1 blocking finding in this change/);
      assert.match(r.headline, /1 blocking finding in this change/);
      assert.doesNotMatch(r.body, /Did not complete/);
      assert.strictEqual(verdict.computeGateVerdict(blocked, 'strict').cut, null);
    });
  });

  describe('crash + a new blocking finding: Blocked, and the crash is still listed', () => {
    it('strict: failure status, blocking headline, and the "Did not complete" line', async () => {
      const r = await post(crashAndBlocked, 'strict');
      assert.strictEqual(r.status.state, 'failure');
      assert.match(r.status.description, /^1 blocking finding in this change/);
      assert.match(r.headline, /1 blocking finding in this change/);
      assert.doesNotMatch(r.headline, /Partial|Passed/);
      assert.match(r.body, /Did not complete:\*\* `syntax`/);
      assert.match(r.body, /boom from syntax/);
      const g = gluecron.buildGluecronPayload({ repository: 'alice/webapp', sha: SHA, scanResult: crashAndBlocked });
      assert.strictEqual(g.status, 'failed');
    });
    it('advisory: still never red, still names the crash in words', async () => {
      const r = await post(crashAndBlocked, 'advisory');
      assert.strictEqual(r.status.state, 'success');
      assert.match(r.body, /Did not complete:\*\* `syntax`/);
      assert.doesNotMatch(r.headline, /All checks passed|Passed/);
    });
  });

  describe('hand-built shapes: what is and is not a crash', () => {
    const base = { status: 'complete', totalIssues: 0, duration: 1, engine: 'cli', findings: [], findingSummary: {}, changedFiles: 0, engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null } };
    it('a module that failed on findings (errors > 0, not stamped crashed) is not a cut', () => {
      const r = { ...base, totalIssues: 2, modules: [{ name: 'secrets', status: 'failed', checks: 4, issues: 2 }, { name: 'lint', status: 'passed', checks: 3, issues: 0 }] };
      assert.strictEqual(verdict.computeGateVerdict(r, 'strict').cut, null);
      assert.strictEqual(verdict.gradeWithheldOf(r), null);
    });
    it('the same module stamped crashed IS a cut', () => {
      const r = { ...base, modules: [{ name: 'secrets', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: x' }, { name: 'lint', status: 'passed', checks: 3, issues: 0 }] };
      assert.strictEqual(verdict.computeGateVerdict(r, 'strict').partial, 'PARTIAL');
    });
    it('every module crashed: NOT CHECKED, in the headline and the status', async () => {
      const r = { ...base, modules: [{ name: 'secrets', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: x' }] };
      assert.strictEqual(verdict.computeGateVerdict(r, 'strict').partial, 'NOT_CHECKED');
      assert.strictEqual(verdict.checkedOf(r), 'not_checked');
      const out = await post(r, 'strict');
      assert.match(out.headline, /Not checked — no module completed/);
      assert.match(out.status.description, /^Not checked — no module completed/);
      assert.strictEqual(out.status.state, 'success');
    });
    it('a time-budget cut keeps its own words (unchanged), and says nothing about a crash that did not happen', async () => {
      const r = { ...base, modules: [{ name: 'lint', status: 'passed', checks: 3, issues: 0 }], engineMeta: { gateStatus: 'PARTIAL', deferred: [{ module: 'deep', reason: 'budget 60s' }], budget: { seconds: 60, intended: 2, ran: 1, deferredCount: 1 } } };
      const out = await post(r, 'advisory');
      assert.match(out.headline, /Partial scan, not a pass — 1 of 2 modules ran, 1 not checked \(time budget\)/);
      assert.match(out.status.description, /^Partial — 1 of 2 modules ran, none blocking; 1 not checked \(budget\)/);
      assert.strictEqual(verdict.computeGateVerdict(r, 'advisory').cut.byBudget, true);
      assert.deepStrictEqual(verdict.computeGateVerdict(r, 'advisory').cut.crashed, []);
    });
  });

  describe('a stored scan row keeps the crash (read path)', () => {
    it('some modules crashed -> PARTIAL, whatever score an older write stored; all crashed -> NOT_CHECKED', () => {
      const results = [{ name: 'a', status: 'passed', checks: 1, issues: 0 }, { name: 'b', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: x' }];
      assert.strictEqual(verdict.storedGradeWithheldOf({ status: 'completed', score: 100, results }), 'PARTIAL');
      assert.strictEqual(verdict.storedScoreForRead({ status: 'completed', score: 100, results }), null);
      assert.strictEqual(verdict.storedVerdictOf({ status: 'completed', score: null, results }).checked, 'partial');
      assert.strictEqual(verdict.storedGradeWithheldOf({ status: 'completed', score: 100, results: [results[1]] }), 'NOT_CHECKED');
    });
    it('control: the same row without a crash stamp keeps its grade', () => {
      const results = [{ name: 'a', status: 'passed', checks: 1, issues: 0 }, { name: 'b', status: 'passed', checks: 2, issues: 0 }];
      assert.strictEqual(verdict.storedGradeWithheldOf({ status: 'completed', score: 100, results }), null);
      assert.strictEqual(verdict.storedScoreForRead({ status: 'completed', score: 100, results }), 100);
    });
  });
});

// =============================================================================
// Review findings on PR 7339: the paid-scan READ paths (Stripe metadata replay
// and /api/scan/status) and the scan page must not lose the crash.
// =============================================================================
// A crashed module is stored as `name:skipped:0:0:ms`, indistinguishable from a
// by-design skip, and the metadata kept only `gate_status` and `budget_*`, so a
// crash-only paid scan replayed as "Your code passed all checks". The crash is
// now stored beside the budget keys (`crashed_*`) and read back through the
// SAME functions the live path uses (crashedModulesOf, checkedOf, partialSummaryOf).
//
// Control pairs: crash-only metadata -> partial, not passed | clean metadata -> passed
//                budget-cut metadata -> unchanged            | legacy metadata (no crashed key) -> unchanged
//                crash row -> names the module, not the budget | budget row -> keeps the budget wording
// =============================================================================
const fs = require('node:fs');
const canStripTypes = (() => { try { require('../website/app/lib/scan-outcome.ts'); return true; } catch { return false; } })();
const outcome = canStripTypes ? require('../website/app/lib/scan-outcome.ts') : null;
const tsOpt = canStripTypes ? {} : { skip: 'runtime cannot require .ts (needs Node >= 22.18 type-stripping)' };

// What Stripe stores: the `metadata[...]` params the writer produced, read back as a plain object.
function stored(params) {
  const md = {};
  for (const [k, v] of Object.entries(params)) md[k.replace(/^metadata\[|\]$/g, '')] = v;
  return md;
}
// What the cached replay in /api/scan/run and the metadata fallback in /api/scan/status return.
function replayed(md) {
  const engineMeta = verdict.engineMetaFromMetadata(md);
  return { engineMeta, ...verdict.verdictFieldsOf(engineMeta) };
}
const ok = (name) => ({ name, status: 'passed', checks: 2, issues: 0, duration: 1 });
const crashedMod = (name) => ({ name, status: 'skipped', checks: 0, issues: 0, duration: 1, crashed: 'Error: boom', skipped: 'did not complete: Error: boom' });
const BLOCKED_META = { gateStatus: 'BLOCKED', deferred: [], budget: null };
const replayBody = (r, totalIssues = 0) => ({ status: 'complete', cached: true, modules: [], totalIssues, partial: r.partial, checked: r.checked });

describe('GT-F.94 paid-scan read paths keep the crash (Stripe metadata)', () => {
  let crashOnly;
  before(async () => { crashOnly = await realScan({ source: CLEAN, throws: true }); });

  it('real crash-only output: written with the verdict, read back as partial and never passed', () => {
    const md = stored(verdict.gateMetadataParams(crashOnly.engineMeta, crashOnly.modules));
    assert.strictEqual(md.gate_status, 'BLOCKED', 'the engine verdict is stored as before');
    assert.strictEqual(md.crashed_count, '1');
    assert.match(md.crashed_modules, /^syntax$/);
    const r = replayed(md);
    assert.strictEqual(r.checked, 'partial');
    assert.strictEqual(r.partial.status, 'PARTIAL');
    assert.deepStrictEqual(r.partial.crashed, ['syntax']);
    assert.match(r.partial.sentence, /`syntax`/);
    assert.doesNotMatch(r.partial.sentence, /budget/i);
    // the very function the live path uses gives the same answer for the live result
    assert.strictEqual(verdict.partialSummaryOf(crashOnly).status, r.partial.status);
    assert.deepStrictEqual(verdict.partialSummaryOf(crashOnly).crashed, r.partial.crashed);
  });

  it('the replay of a crash-only paid scan classifies as partial, not passed', { ...tsOpt }, () => {
    const r = replayed(stored(verdict.gateMetadataParams(crashOnly.engineMeta, crashOnly.modules)));
    const o = outcome.classifyScanResponse(true, 200, replayBody(r));
    assert.strictEqual(o.kind, 'partial');
    assert.notStrictEqual(o.kind, 'passed');
    assert.match(outcome.gateLine(o, 5), /^GATE: PARTIAL/);
  });

  it('every module crashed: not checked', () => {
    const mods = [crashedMod('a'), crashedMod('b')];
    const r = replayed(stored(verdict.gateMetadataParams(BLOCKED_META, mods)));
    assert.strictEqual(r.checked, 'not_checked');
    assert.strictEqual(r.partial.status, 'NOT_CHECKED');
    assert.deepStrictEqual(r.partial.crashed, ['a', 'b']);
  });

  it('CONTROL: clean metadata writes no crash key and replays as passed', { ...tsOpt }, () => {
    const params = verdict.gateMetadataParams({ gateStatus: 'PASSED', deferred: [], budget: null }, [ok('a'), ok('b')]);
    assert.deepStrictEqual(Object.keys(params), ['metadata[gate_status]']);
    const r = replayed(stored(params));
    assert.strictEqual(r.checked, 'full');
    assert.strictEqual(r.partial, null);
    assert.strictEqual(outcome.classifyScanResponse(true, 200, replayBody(r)).kind, 'passed');
  });

  it('CONTROL: budget-cut metadata is unchanged (same keys, same numbers, the budget sentence)', () => {
    const meta = { gateStatus: 'PARTIAL', deferred: [{ module: 'deep', reason: 'budget 60s' }], budget: { seconds: 60, intended: 2, ran: 1, deferredCount: 1 } };
    const params = verdict.gateMetadataParams(meta, [ok('lint')]);
    assert.deepStrictEqual(params, {
      'metadata[gate_status]': 'PARTIAL', 'metadata[budget_ran]': '1', 'metadata[budget_intended]': '2', 'metadata[budget_deferred]': '1', 'metadata[budget_seconds]': '60',
    });
    assert.deepStrictEqual(params, verdict.gateMetadataParams(meta), 'the second argument is optional: old callers behave as before');
    const r = replayed(stored(params));
    assert.strictEqual(r.checked, 'partial');
    assert.strictEqual(r.partial.crashed, undefined);
    assert.match(r.partial.sentence, /budget|time/i);
    assert.deepStrictEqual({ ran: r.partial.ran, intended: r.partial.intended, deferred: r.partial.deferred, seconds: r.partial.seconds }, { ran: 1, intended: 2, deferred: 1, seconds: 60 });
  });

  it('CONTROL: legacy metadata with no crash key behaves exactly as before', () => {
    const legacy = { gate_status: 'BLOCKED' };
    const r = replayed(legacy);
    assert.strictEqual(r.checked, 'full');
    assert.strictEqual(r.partial, null);
    assert.strictEqual(verdict.engineMetaFromMetadata({}), null, 'no verdict, no crash: not claimed to be cut');
    assert.strictEqual(verdict.engineMetaFromMetadata({ crashed_count: '0', gate_status: 'PASSED' }).crashed, undefined);
  });

  it('a long crash list fits Stripe\'s 500-character value limit, with the count exact', () => {
    const mods = [ok('fine')];
    for (let i = 0; i < 80; i++) mods.push(crashedMod(`module-with-a-long-name-${i}`));
    const params = verdict.gateMetadataParams(BLOCKED_META, mods);
    for (const v of Object.values(params)) assert.ok(v.length <= 500, `value of ${v.length} chars`);
    const r = replayed(stored(params));
    assert.strictEqual(r.checked, 'partial');
    assert.ok(r.partial.crashed.length < 80, 'the name list is truncated');
    assert.match(r.partial.sentence, /80 did not complete/);
    assert.match(r.partial.sentence, /\+77 more/);
    assert.strictEqual(r.partial.ran, 1);
    assert.strictEqual(r.partial.intended, 81);
  });

  it('completedModules does not count a crashed module as scanned', () => {
    const md = stored(verdict.gateMetadataParams(BLOCKED_META, [ok('a'), crashedMod('b'), ok('c')]));
    assert.strictEqual(verdict.completedModulesOf({ engineMeta: verdict.engineMetaFromMetadata(md) }, 3), 2);
    assert.strictEqual(verdict.completedModulesOf({ modules: [ok('a'), crashedMod('b')] }, 2), 1);
    assert.strictEqual(verdict.completedModulesOf({ modules: [ok('a'), ok('b')] }, 2), 2, 'control: nothing crashed, nothing taken off');
  });

  it('both writers pass the module list and both readers go through the shared verdict functions', () => {
    const read = (f) => fs.readFileSync(path.join(ROOT, 'website', 'app', f), 'utf8');
    assert.match(read('api/scan/run/route.ts'), /gateMetadataParams\(result\.engineMeta, result\.modules\)/);
    assert.match(read('lib/scan-executor.ts'), /gateMetadataParams\(result\.engineMeta, result\.modules\)/);
    const run = read('api/scan/run/route.ts');
    assert.match(run, /engineMetaFromMetadata\(pi\.metadata\)/);
    assert.match(run, /partialSummaryOf\(\{ engineMeta: replayMeta \}\)/);
    assert.match(run, /checkedOf\(\{ engineMeta: replayMeta \}\)/);
    assert.match(read('api/scan/status/route.ts'), /verdictFieldsOf\(storedMeta\)/);
  });
});

describe('GT-F.94 a stored crash row names the module, not the time budget', () => {
  const crashRow = { status: 'completed', score: null, results: [ok('a'), crashedMod('syntax')] };
  const budgetRow = { status: 'completed', score: null, results: [ok('a'), { name: 'deep', status: 'skipped', checks: 0, issues: 0, duration: 0, skipped: verdict.BUDGET_SKIP_REASON, budgetSeconds: 60 }] };

  it('crash row: partial with the crashed names and a sentence that does not blame the budget', () => {
    const v = verdict.storedVerdictOf(crashRow);
    assert.strictEqual(v.checked, 'partial');
    assert.strictEqual(v.partial.status, 'PARTIAL');
    assert.deepStrictEqual(v.partial.crashed, ['syntax']);
    assert.match(v.partial.sentence, /`syntax`/);
    assert.doesNotMatch(v.partial.sentence, /budget/i);
    assert.strictEqual(v.gradeWithheld, 'PARTIAL');
  });
  it('CONTROL: budget row keeps the budget wording and names no crash', () => {
    const v = verdict.storedVerdictOf(budgetRow);
    assert.strictEqual(v.partial.status, 'PARTIAL');
    assert.strictEqual(v.partial.crashed, undefined);
    assert.match(v.partial.sentence, /budget|60s|time/i);
  });
  it('CONTROL: a clean row has no partial, and a failed row is never read as crashed', () => {
    assert.strictEqual(verdict.storedVerdictOf({ status: 'completed', score: 100, results: [ok('a'), ok('b')] }).partial, null);
    assert.strictEqual(verdict.storedVerdictOf({ status: 'failed', score: null, results: [crashedMod('x')] }).partial, null);
  });
  it('the scan page names the crashed module(s) and blames the budget only when nothing crashed', () => {
    const page = fs.readFileSync(path.join(ROOT, 'website', 'app', 'scan', 'status', 'page.tsx'), 'utf8');
    assert.match(page, /cut\.sentence \|\| cutFallbackSentence\(scanResult\?\.partial\?\.crashed\)/);
    assert.doesNotMatch(page, /cut\.sentence \|\| "The scan was cut short by its time budget/, 'the budget wording is no longer the unconditional fallback');
    const fn = page.slice(page.indexOf('function cutFallbackSentence'), page.indexOf('interface BudgetSummary'));
    assert.match(fn, /crashed\.slice\(0, 3\)/);
    assert.match(fn, /did not complete/);
    assert.match(fn, /time budget/, 'control: the budget wording stays for a budget cut');
  });
});
