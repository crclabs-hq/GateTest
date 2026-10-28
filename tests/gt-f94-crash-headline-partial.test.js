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
