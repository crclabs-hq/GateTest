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
const { execFileSync } = require('node:child_process');
const {
  DEFAULT_BRANCH, buildIsolatedGitEnv, scrubSecrets,
  publishStandingBranch, runPrecisionStandingPr, main,
} = require('../scripts/ops/precision-standing-pr');
const { ForgeNotChecked } = require('../scripts/ops/forge-rest');
const { render } = require('../scripts/generate-rule-standing');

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

function makeStubForge({ status = null, forceDraft } = {}) {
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
      const draftVal = forceDraft !== undefined ? forceDraft : Boolean(body.draft);
      const pr = { number: 901 + pulls.length, state: 'open', draft: draftVal, head: { ref: body.head }, title: body.title, body: body.body, html_url: 'https://merjax.test/pulls/901' };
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

  it('already_up_to_date noop skips PR upsert and dispatch, and honest draft reports false when forge ignores draft: true', async () => {
    const { next } = makePromotedLedger(REAL_LEDGER);
    const forgeNoop = makeStubForge();
    const noop = await runPrecisionStandingPr({
      mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, dispatch: 'ci.yml', env: VALID_ENV,
      fetchImpl: forgeNoop.fetchImpl, publishBranch: async () => ({ pushed: false, branch: DEFAULT_BRANCH, reason: 'already_up_to_date' }),
    });
    assert.deepEqual([noop.status, noop.action, noop.exitCode, noop.reason, noop.pr, noop.dispatched], ['PASSED', 'noop', 0, 'already_up_to_date', null, null]);
    assert.equal(forgeNoop.calls.length, 0, 'already_up_to_date must not call upsertPull or dispatchWorkflow');

    const forgeNoDraft = makeStubForge({ forceDraft: false });
    const res = await runPrecisionStandingPr({
      mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, env: VALID_ENV,
      fetchImpl: forgeNoDraft.fetchImpl, publishBranch: async () => ({ pushed: true, branch: DEFAULT_BRANCH, sha: 'b'.repeat(40) }),
    });
    assert.equal(res.status, 'PASSED');
    assert.equal(res.pr.draft, false, 'must report forge draft=false honestly');
    assert.equal(res.action, 'created_pr');
    assert.match(res.reason, /draft=false/);
  });

  it('missing/corrupt generator inputs return NOT CHECKED (exit 3) and write summaryOut cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s13-gen-fail-'));
    try {
      const summaryOut = path.join(tmp, 'standing-summary.md');
      const res = await runPrecisionStandingPr({ root: tmp, mode: 'dry-run', summaryOut });
      assert.equal(res.status, 'NOT CHECKED');
      assert.equal(res.action, 'not_checked');
      assert.equal(res.exitCode, 3);
      assert.match(res.reason, /NOT CHECKED: failed to generate rule standing ledger/);
      assert.match(fs.readFileSync(summaryOut, 'utf8'), /NOT CHECKED/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforceProvenBoundFloor checks provenBound, minJudged, warningBound and z even when beforeLedger.thresholds is absent', async () => {
    const beforeNoThresh = clone(REAL_LEDGER);
    delete beforeNoThresh.thresholds;

    const okAfter = clone(REAL_LEDGER);
    const okRes = await runPrecisionStandingPr({ mode: 'dry-run', beforeLedger: beforeNoThresh, afterLedger: okAfter });
    assert.equal(okRes.status, 'PASSED');

    for (const [key, badValue] of [['provenBound', 0.90], ['provenBound', NaN], ['minJudged', 10], ['warningBound', 0.70], ['z', 1.50]]) {
      const after = clone(REAL_LEDGER);
      after.thresholds[key] = badValue;
      const res = await runPrecisionStandingPr({ mode: 'dry-run', beforeLedger: beforeNoThresh, afterLedger: after });
      assert.equal(res.status, 'BLOCKED', `must block lowered/invalid ${key}=${String(badValue)}`);
      assert.equal(res.exitCode, 1);
      assert.ok(res.ratchet.violations.some((v) => v.code === 'threshold_loosened' && v.message.includes(`"${key}"`)));
    }

    const missingThresh = clone(REAL_LEDGER);
    delete missingThresh.thresholds;
    const resMissing = await runPrecisionStandingPr({ mode: 'dry-run', beforeLedger: beforeNoThresh, afterLedger: missingThresh });
    assert.equal(resMissing.status, 'BLOCKED');
    assert.equal(resMissing.exitCode, 1);
  });

  it('real bare-repo publishStandingBranch: dual byte-identical ledgers, noop, isolation, cleanup, URL guard & token scrubbing', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s13-bare-'));
    const bare = path.join(tmp, 'origin.git');
    const seed = path.join(tmp, 'seed');
    const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const countTempDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('precision-standing-pr-')).length;
    try {
      git(['init', '--bare', '-q', '--initial-branch=main', bare], tmp);
      git(['clone', '-q', bare, seed], tmp);
      git(['config', 'user.name', 'test'], seed);
      git(['config', 'user.email', 'test@example.invalid'], seed);
      const initialLedger = render(REAL_LEDGER);
      for (const rel of ['website/app/data/rule-standing.json', 'lib/rule-standing.json']) {
        fs.mkdirSync(path.dirname(path.join(seed, rel)), { recursive: true });
        fs.writeFileSync(path.join(seed, rel), initialLedger);
      }
      git(['add', '-A'], seed);
      git(['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'seed'], seed);
      git(['push', '-q', 'origin', 'main'], seed);

      const secret = 'mcwt_bare_test_secret_987654';
      const poisonedEnv = { PATH: process.env.PATH, GIT_CONFIG_PARAMETERS: "'core.sshCommand=false'", GIT_SSH_COMMAND: 'false', git_dir: '/tmp/bad' };
      const isolated = buildIsolatedGitEnv(poisonedEnv, secret);
      assert.equal(isolated.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(isolated.GIT_CONFIG_GLOBAL, os.devNull);
      assert.equal(isolated.GIT_TERMINAL_PROMPT, '0');
      assert.equal(isolated.GIT_CONFIG_COUNT, '1');
      assert.equal(isolated.GIT_CONFIG_KEY_0, 'http.extraHeader');
      assert.equal(isolated.GIT_CONFIG_VALUE_0, `Authorization: Bearer ${secret}`);
      assert.equal(isolated.GIT_CONFIG_PARAMETERS, undefined);
      assert.equal(isolated.GIT_SSH_COMMAND, undefined);
      assert.equal(isolated.git_dir, undefined);

      const { next } = makePromotedLedger(REAL_LEDGER);
      const renderedNext = render(next);
      const first = publishStandingBranch({
        branch: DEFAULT_BRANCH, base: 'main', renderedLedger: renderedNext, token: secret,
        env: poisonedEnv, commitMessage: 'chore(precision): test push', remoteUrl: bare, allowLocalRemote: true,
      });
      assert.equal(first.pushed, true);
      assert.match(first.sha, /^[0-9a-f]{40}$/);
      const webBlob = git(['--git-dir', bare, 'show', `${DEFAULT_BRANCH}:website/app/data/rule-standing.json`], tmp);
      const libBlob = git(['--git-dir', bare, 'show', `${DEFAULT_BRANCH}:lib/rule-standing.json`], tmp);
      assert.equal(webBlob, renderedNext);
      assert.equal(libBlob, renderedNext);

      const noop = publishStandingBranch({
        branch: DEFAULT_BRANCH, base: 'main', renderedLedger: initialLedger, token: secret,
        env: poisonedEnv, commitMessage: 'chore(precision): noop', remoteUrl: bare, allowLocalRemote: true,
      });
      assert.deepEqual(noop, { pushed: false, branch: DEFAULT_BRANCH, reason: 'already_up_to_date' });

      const beforeDirs = countTempDirs();
      assert.throws(() => publishStandingBranch({
        branch: DEFAULT_BRANCH, base: 'missing-base', renderedLedger: renderedNext, token: secret,
        env: poisonedEnv, commitMessage: 'fail', remoteUrl: bare, allowLocalRemote: true,
      }));
      assert.equal(countTempDirs(), beforeDirs, 'temp dir must be cleaned up in finally on error');

      assert.throws(() => publishStandingBranch({ branch: 'main', base: 'main', renderedLedger: renderedNext, token: secret, env: VALID_ENV, commitMessage: 'x' }), /protected\/base/);
      assert.throws(() => publishStandingBranch({ branch: DEFAULT_BRANCH, base: 'main', renderedLedger: renderedNext, token: secret, env: { ...VALID_ENV, GITHUB_SERVER_URL: `file://${bare}` }, commitMessage: 'x' }), /unsupported server URL/);
      assert.throws(() => publishStandingBranch({ branch: DEFAULT_BRANCH, base: 'main', renderedLedger: renderedNext, token: secret, env: VALID_ENV, commitMessage: 'x', remoteUrl: bare }), /unsupported remote URL/);
      assert.throws(() => publishStandingBranch({ branch: DEFAULT_BRANCH, base: 'main', renderedLedger: renderedNext, token: secret, env: VALID_ENV, commitMessage: 'x', remoteUrl: `file://${bare}`, allowLocalRemote: true }), /unsupported remote URL/);

      const b64 = Buffer.from(secret, 'utf8').toString('base64');
      assert.equal(scrubSecrets(`fatal: 403 for ${secret} (${b64}) Authorization: Bearer leaked`, secret), 'fatal: 403 for [REDACTED] ([REDACTED]) Authorization: Bearer [REDACTED]');

      const netErr = (() => {
        try {
          publishStandingBranch({
            branch: DEFAULT_BRANCH, base: 'main', renderedLedger: renderedNext, token: secret,
            env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'ccantynz/gatetest', GITHUB_SERVER_URL: 'http://127.0.0.1:1' },
            commitMessage: 'net fail',
          });
          return null;
        } catch (e) { return e; }
      })();
      assert.ok(netErr instanceof ForgeNotChecked, `git network error must map to ForgeNotChecked, got: ${netErr}`);
      assert.equal(netErr.message.includes(secret), false);
      assert.equal(netErr.message.includes(b64), false);

      const leaked = await runPrecisionStandingPr({
        mode: 'apply', beforeLedger: REAL_LEDGER, afterLedger: next, env: { ...VALID_ENV, MERJAX_TOKEN: secret },
        publishBranch: async () => { throw new ForgeNotChecked(`401 failed using ${secret} and ${b64}`); },
      });
      assert.equal(leaked.status, 'NOT CHECKED');
      assert.equal(leaked.exitCode, 3);
      assert.equal(leaked.reason.includes(secret), false);
      assert.equal(leaked.reason.includes(b64), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('workflow standing-pr bash step maps exit 3 to not-checked.txt and Verdict judges failure & NOT CHECKED', () => {
    const loadYaml = (t) => { try { return require(path.join(ROOT, 'node_modules', 'js-yaml')).load(t); } catch { return require('js-yaml').load(t); } };
    const wf = loadYaml(fs.readFileSync(path.join(ROOT, '.gluecron', 'workflows', 'precision.yml'), 'utf8')); // retired-ok: .gluecron/workflows is the compatibility directory name
    const byName = Object.fromEntries(wf.jobs.precision.steps.filter((s) => s.run).map((s) => [s.name, s.run]));
    const runBash = (script, cwd, env = {}) => {
      try { return { code: 0, out: execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...env } }) }; } catch (e) { return { code: e.status, out: `${e.stdout || ''}${e.stderr || ''}` }; }
    };
    const mkDir = (exitCode) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s13-wf-'));
      const D = path.join(dir, '.gatetest-precision');
      fs.mkdirSync(D, { recursive: true });
      fs.writeFileSync(path.join(D, 'not-checked.txt'), '');
      fs.writeFileSync(path.join(D, 'job'), 'all\n');
      fs.writeFileSync(path.join(D, 'shards'), '1\n');
      fs.writeFileSync(path.join(D, 'installed'), '');
      fs.writeFileSync(path.join(D, 'deadline'), `${Math.floor(Date.now() / 1000) + 3000}\n`);
      for (const k of ['known-good', 'known-bad', 'determinism', 'shard-1']) fs.writeFileSync(path.join(D, `${k}.exit`), '0\n');
      fs.writeFileSync(path.join(D, 'shard-1.json'), JSON.stringify({ shard: { index: 1, of: 1 }, expected: ['express'], repos: [{ name: 'express', sha: 'aaaa', blocking: 0, ceiling: 0, ok: true, liveAdvisories: 0, environmentFindings: 0 }], failures: [], complete: true }));
      fs.mkdirSync(path.join(dir, 'scripts', 'ops'), { recursive: true });
      fs.mkdirSync(path.join(dir, 'reliability-corpus'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'reliability-corpus', 'real-world.json'), JSON.stringify({ repos: [{ name: 'express', sha: 'aaaa', maxBlocking: 0 }] }));
      fs.writeFileSync(path.join(dir, 'scripts', 'real-world-precision.js'), `module.exports = { MANIFEST: require('path').join(__dirname, '..', 'reliability-corpus', 'real-world.json') };\n`);
      fs.copyFileSync(path.join(ROOT, 'scripts', 'ops', 'precision-verdict.js'), path.join(dir, 'scripts', 'ops', 'precision-verdict.js'));
      fs.writeFileSync(path.join(dir, 'scripts', 'ops', 'precision-standing-pr.js'), `process.exit(${exitCode});\n`);
      return dir;
    };
    const d3 = mkDir(3);
    const d1 = mkDir(1);
    try {
      const s3 = runBash(byName['Rule standing update (draft PR, ratchet-guarded)'], d3);
      assert.equal(s3.code, 0, s3.out);
      assert.match(fs.readFileSync(path.join(d3, '.gatetest-precision', 'not-checked.txt'), 'utf8'), /^standing-pr: NOT CHECKED/m);
      const v3 = runBash(byName['Verdict — what was NOT checked'], d3);
      assert.equal(v3.code, 1);
      assert.match(v3.out, /red on purpose[\s\S]*- standing-pr: NOT CHECKED/);

      const s1 = runBash(byName['Rule standing update (draft PR, ratchet-guarded)'], d1);
      assert.equal(s1.code, 1);
      const v1 = runBash(byName['Verdict — what was NOT checked'], d1);
      assert.equal(v1.code, 1);
      assert.match(v1.out, /standing-pr: FAILED \(exit 1\)/);
    } finally {
      fs.rmSync(d3, { recursive: true, force: true });
      fs.rmSync(d1, { recursive: true, force: true });
    }
  });
});
