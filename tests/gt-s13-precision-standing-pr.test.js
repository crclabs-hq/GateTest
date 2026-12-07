'use strict';

/**
 * GT-S.13 control-pair tests for scripts/ops/precision-standing-pr.js:
 * quiet no-op, valid promotion draft PR proposal + apply (draft: true,
 * autoMerge: false), fail-closed ratchet refusal (n=5 / lowerBound=0.70 /
 * lowered PROVEN_BOUND / protected branch), and three-state NOT CHECKED.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { DEFAULT_BRANCH, runPrecisionStandingPr, main } = require('../scripts/ops/precision-standing-pr');

const ROOT = path.resolve(__dirname, '..');
const REAL_LEDGER = JSON.parse(fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));

function makePromotedLedger(baseLedger, overrides = {}) {
  const next = clone(baseLedger);
  const target = next.rules.find((r) => r.standing === 'unproven' && r.capAtWarning !== true);
  assert.ok(target, 'live ledger must have an unproven rule for control-pair testing');
  Object.assign(target, {
    standing: 'proven', controlPair: true, controlPairs: 1, n: 80, tp: 80, fp: 0, lowerBound: 0.954,
    judged: [{ source: 'real-third-party-corpus', real: 80, acceptable: 0, falsePositive: 0, unsure: 0 }],
    ...overrides,
  });
  return { next, ruleId: target.ruleId };
}

function makeStubForge({ status = null } = {}) {
  const pulls = [];
  const calls = [];
  const json = (code, data) => ({ status: code, statusText: String(code), text: async () => (data === undefined ? '' : JSON.stringify(data)) });
  async function fetchImpl(url, init) {
    const u = new URL(url);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method: init.method, path: u.pathname, body });
    if (status) return json(status, { message: 'forced' });
    const rel = u.pathname.replace(/^.*\/repos\/[^/]+\/[^/]+/, '');
    if (init.method === 'GET' && rel === '/pulls') return json(200, pulls.filter((p) => p.state === 'open'));
    if (init.method === 'POST' && rel === '/pulls') {
      const pr = { number: 901 + pulls.length, state: 'open', draft: Boolean(body.draft), head: { ref: body.head }, title: body.title, body: body.body, html_url: 'https://merjax.test/pulls/901' };
      pulls.push(pr);
      return json(201, pr);
    }
    const m = /^\/pulls\/(\d+)$/.exec(rel);
    if (init.method === 'PATCH' && m) {
      const pr = pulls.find((p) => p.number === Number(m[1]));
      Object.assign(pr, body);
      return json(200, pr);
    }
    if (init.method === 'POST' && /^\/actions\/workflows\/[^/]+\/dispatches$/.test(rel)) return json(204);
    return json(404, { message: `unhandled ${init.method} ${rel}` });
  }
  return { fetchImpl, calls, pulls };
}

const VALID_ENV = {
  MERJAX_TOKEN: 'mcwt_test_token', GITHUB_API_URL: 'https://merjax.test/api/v3',
  MERJAX_API_URL: 'https://merjax.test/api/v2', GITHUB_REPOSITORY: 'ccantynz/gatetest',
};

describe('GT-S.13: precision-standing-pr control pairs', () => {
  it('quiet control: unchanged standing returns action=noop with zero branch/PR calls', async () => {
    const forge = makeStubForge();
    let pushed = 0;
    const res = await runPrecisionStandingPr({
      mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: clone(REAL_LEDGER),
      env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch: async () => { pushed += 1; return { pushed: true }; },
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.action, 'noop');
    assert.equal(res.exitCode, 0);
    assert.equal(res.proposal, null);
    assert.deepEqual([pushed, forge.calls.length], [0, 0]);

    let out = '';
    const code = await main(['--dry-run'], { stdout: { write: (s) => { out += s; } }, stderr: { write: () => {} } });
    assert.equal(code, 0);
    assert.match(out, /PASSED \(noop\)/);
  });

  it('positive control: valid promotion builds deterministic draft proposal and opens/updates draft PR without auto-merge', async () => {
    const { next, ruleId } = makePromotedLedger(REAL_LEDGER);
    const forge = makeStubForge();
    let publishCalls = 0;
    const publishBranch = async (args) => { publishCalls += 1; return { pushed: true, branch: args.branch, sha: 'a'.repeat(40) }; };

    const dry = await runPrecisionStandingPr({ mode: 'dry-run', beforeLedger: REAL_LEDGER, afterLedger: next, date: '2026-12-07', fetchImpl: forge.fetchImpl, publishBranch });
    assert.equal(dry.status, 'PASSED');
    assert.equal(dry.action, 'dry_run_proposal');
    assert.deepEqual([dry.proposal.draft, dry.proposal.autoMerge, dry.proposal.branch, dry.proposal.ratchetVerdict], [true, false, DEFAULT_BRANCH, 'PASSED']);
    assert.deepEqual(dry.proposal.promotedRules, [ruleId]);
    assert.match(dry.proposal.body, new RegExp(ruleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.deepEqual([publishCalls, forge.calls.length], [0, 0]);

    const applied = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, date: '2026-12-07', dispatch: 'ci.yml', env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch });
    assert.deepEqual([applied.status, applied.action, applied.pr.draft, applied.pr.autoMerge, publishCalls], ['PASSED', 'created_draft_pr', true, false, 1]);
    const postPr = forge.calls.find((c) => c.method === 'POST' && c.path.endsWith('/pulls'));
    assert.deepEqual([postPr.body.draft, postPr.body.head], [true, DEFAULT_BRANCH]);
    assert.equal(forge.calls.some((c) => /merge/i.test(c.path) || c.method === 'PUT'), false);

    const second = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, date: '2026-12-07', env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch });
    assert.equal(second.action, 'updated_draft_pr');
    assert.equal(second.pr.number, applied.pr.number);
    assert.equal(forge.pulls.length, 1);
  });

  it('negative control (ratchet refusal): weak promotion (n=5, lowerBound=0.70), lowered PROVEN_BOUND, or protected branch fails closed', async () => {
    const forge = makeStubForge();
    let publishCalls = 0;
    const publishBranch = async () => { publishCalls += 1; return { pushed: true }; };

    const weak = makePromotedLedger(REAL_LEDGER, { n: 5, tp: 4, fp: 1, lowerBound: 0.70, judged: [{ source: 'real-third-party-corpus', real: 4, acceptable: 0, falsePositive: 1, unsure: 0 }] });
    const resWeak = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: weak.next, env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch });
    assert.equal(resWeak.status, 'BLOCKED');
    assert.equal(resWeak.exitCode, 1);
    assert.equal(resWeak.pr, null);
    assert.ok(resWeak.ratchet.violations.some((v) => v.code === 'insufficient_judged_evidence'));
    assert.ok(resWeak.ratchet.violations.some((v) => v.code === 'precision_bound_below_threshold'));

    const loweredBound = clone(REAL_LEDGER);
    loweredBound.thresholds.provenBound = 0.80;
    const resBound = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: loweredBound, env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch });
    assert.equal(resBound.status, 'BLOCKED');
    assert.equal(resBound.exitCode, 1);
    assert.ok(resBound.ratchet.violations.some((v) => v.code === 'threshold_loosened'));

    const badBranch = await runPrecisionStandingPr({ mode: 'apply', branch: 'main', beforeLedger: REAL_LEDGER, afterLedger: makePromotedLedger(REAL_LEDGER).next, env: VALID_ENV, fetchImpl: forge.fetchImpl, publishBranch });
    assert.equal(badBranch.status, 'BLOCKED');
    assert.equal(badBranch.exitCode, 1);
    assert.equal(publishCalls, 0);
    assert.equal(forge.calls.length, 0);
  });

  it('three-state honesty control: missing/placeholder token on --apply, corrupt ledger, or HTTP 403 returns NOT CHECKED', async () => {
    const { next } = makePromotedLedger(REAL_LEDGER);
    const forge = makeStubForge();
    let publishCalls = 0;
    const publishBranch = async () => { publishCalls += 1; return { pushed: true }; };

    for (const badEnv of [{}, { MERJAX_TOKEN: '${{ secrets.GITHUB_TOKEN }}' }]) {
      const res = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, env: badEnv, fetchImpl: forge.fetchImpl, publishBranch });
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.action, 'not_checked');
      assert.equal(res.exitCode, 3);
      assert.match(res.reason, /NOT CHECKED: missing token/);
      assert.equal(res.pr, null);
    }
    assert.equal(publishCalls, 0);
    assert.equal(forge.calls.length, 0);

    const corrupt = await runPrecisionStandingPr({ mode: 'dry-run', beforeLedger: null, afterLedger: next });
    assert.equal(corrupt.status, 'NOT CHECKED');
    assert.equal(corrupt.exitCode, 3);

    const refused = await runPrecisionStandingPr({ mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, env: VALID_ENV, fetchImpl: makeStubForge({ status: 403 }).fetchImpl, publishBranch: async () => ({ pushed: true }) });
    assert.equal(refused.status, 'NOT CHECKED');
    assert.equal(refused.exitCode, 3);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s13-cli-'));
    try {
      const summaryOut = path.join(tmp, 'summary.md');
      let stdout = '';
      const code = await main(['--apply', '--summary-out', summaryOut], { stdout: { write: (s) => { stdout += s; } }, stderr: { write: () => {} } }, { beforeLedger: REAL_LEDGER, afterLedger: next, env: {} });
      assert.equal(code, 3);
      assert.match(stdout, /NOT CHECKED.*missing token/);
      assert.match(fs.readFileSync(summaryOut, 'utf8'), /Nightly Rule Standing Update/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
