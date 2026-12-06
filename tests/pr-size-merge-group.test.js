'use strict';

// Control-pair tests for merge_group batch handling in PrSizeModule (CI run #5934).
// A multi-PR merge_group batch (strict first-parent chain of >= 2 merge commits)
// is evaluated PR-by-PR so N individually compliant PRs never false-fail when their
// sum exceeds a single-PR ceiling, while any oversized PR, per-file violation,
// non-merge chain, single-PR preview, or cross-PR bypass attempt still blocks.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PrSizeModule = require('../src/modules/pr-size');
const {
  resolveMergeBatchChain, evaluateMergeBatch, getSliceDiff, isGeneratedBaselineAtCommit,
} = require('../src/core/pr-size-merge-group');

const ENV_KEYS = ['GITHUB_EVENT_NAME', 'MERJAX_EVENT_NAME', 'GLUECRON_EVENT_NAME', 'GITHUB_BASE_REF', 'GITHUB_EVENT_PATH']; // retired-ok: test saves/restores legacy alias
const lines = (tag, n) => Array.from({ length: n }, (_, i) => `const ${tag}_${i} = ${i};`).join('\n') + '\n';

function createRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prsize-mg-'));
  const git = (...args) => execFileSync('git', [
    '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null',
    ...args,
  ], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const write = (rel, text) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text);
  };
  const remove = (rel) => fs.rmSync(path.join(dir, rel), { force: true });
  const commit = (msg) => { git('add', '-A'); git('commit', '-q', '-m', msg); return git('rev-parse', 'HEAD'); };

  git('init', '-q', '-b', 'main');
  write('README.md', 'seed\n');
  commit('base');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  const mergePr = (name, fn, commitMsg, mergeMsg, fromRef = 'origin/main') => {
    const base = git('rev-parse', 'HEAD');
    git('checkout', '-q', '-b', name, fromRef);
    fn({ write, remove });
    commit(commitMsg || `${name} changes`);
    git('checkout', '-q', 'main');
    git('reset', '--hard', '-q', base);
    git('merge', '-q', '--no-ff', '-m', mergeMsg || `Merge pull request ${name}`, name);
    return git('rev-parse', 'HEAD');
  };

  return { dir, git, write, remove, commit, mergePr };
}

async function runPrSize(dir, moduleConfig = {}) {
  const checks = [];
  const result = { addCheck(name, passed, details) { checks.push({ name, passed, ...(details || {}) }); } };
  await new PrSizeModule().run(result, {
    projectRoot: dir,
    getModuleConfig() { return moduleConfig; },
    get() { return null; },
  });
  return checks;
}

const blockingErrors = (checks) => checks.filter((c) => !c.passed && c.severity === 'error');

describe('PrSizeModule — merge_group multi-PR batch verification', () => {
  let repo;
  const saved = {};

  beforeEach(() => {
    for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
    repo = createRepo();
  });

  afterEach(() => {
    fs.rmSync(repo.dir, { recursive: true, force: true });
    for (const k of ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('POSITIVE CONTROL 1: 3 compliant 400-line PRs fail combined without merge_group and pass with merge_group', async () => {
    repo.mergePr('pr-1', ({ write }) => write('src/a.js', lines('a', 400)));
    repo.mergePr('pr-2', ({ write }) => write('src/b.js', lines('b', 400)));
    repo.mergePr('pr-3', ({ write }) => write('src/c.js', lines('c', 400)));

    // Without merge_group: combined 1,200 > 1,000 fails.
    const withoutMg = await runPrSize(repo.dir);
    assert.ok(blockingErrors(withoutMg).some((c) => c.name === 'pr-size:too-many-lines'));

    // With GITHUB_EVENT_NAME=merge_group: each 400-line PR passes individually.
    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const withMg = await runPrSize(repo.dir);
    assert.deepEqual(blockingErrors(withMg), []);
    const summary = withMg.find((c) => c.name === 'pr-size:summary');
    assert.ok(summary && summary.passed);
    assert.equal(summary.mergeGroupBatch, 3);
    assert.match(summary.message, /merge_group batch \(3 PRs checked individually\)/);

    // MERJAX_EVENT_NAME alias behaves identically.
    delete process.env.GITHUB_EVENT_NAME;
    process.env.MERJAX_EVENT_NAME = 'merge_group';
    const withMerjax = await runPrSize(repo.dir);
    assert.deepEqual(blockingErrors(withMerjax), []);
    assert.equal(withMerjax.find((c) => c.name === 'pr-size:summary').mergeGroupBatch, 3);
  });

  it('NEGATIVE CONTROL 1: a 1,200-line PR hidden inside a 3-PR merge_group batch still blocks and cites its SHA', async () => {
    repo.mergePr('pr-1', ({ write }) => write('src/a.js', lines('a', 50)));
    const badSha = repo.mergePr('pr-2', ({ write }) => {
      write('src/b1.js', lines('b1', 400));
      write('src/b2.js', lines('b2', 400));
      write('src/b3.js', lines('b3', 400));
    });
    repo.mergePr('pr-3', ({ write }) => write('src/c.js', lines('c', 50)));

    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const checks = await runPrSize(repo.dir);
    const err = blockingErrors(checks).find((c) => c.name === 'pr-size:too-many-lines');
    assert.ok(err, 'PR #2 exceeding maxLinesChangedError must still fail');
    assert.equal(err.commit, badSha);
    assert.ok(err.message.includes(badSha.slice(0, 12)), `expected SHA ${badSha.slice(0, 12)} in "${err.message}"`);
  });

  it('NEGATIVE CONTROL 2: [pr-size-ok] on PR #1 never leaks to oversized PR #2', async () => {
    const sha1 = repo.mergePr('pr-1', ({ write }) => {
      write('src/p1a.js', lines('p1a', 400));
      write('src/p1b.js', lines('p1b', 400));
      write('src/p1c.js', lines('p1c', 400));
    }, 'large PR 1\n\n[pr-size-ok]');
    const sha2 = repo.mergePr('pr-2', ({ write }) => {
      write('src/p2a.js', lines('p2a', 400));
      write('src/p2b.js', lines('p2b', 400));
      write('src/p2c.js', lines('p2c', 400));
    }, 'large PR 2 without bypass');

    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const checks = await runPrSize(repo.dir);
    const pr1Warn = checks.find((c) => c.name === 'pr-size:too-many-lines' && c.commit === sha1);
    const pr2Err = checks.find((c) => c.name === 'pr-size:too-many-lines' && c.commit === sha2);
    assert.ok(pr1Warn && pr1Warn.passed && pr1Warn.severity === 'warning', 'PR #1 bypass honored for PR #1 only');
    assert.ok(pr2Err && !pr2Err.passed && pr2Err.severity === 'error', 'PR #2 without bypass still blocks');
  });

  it('NEGATIVE CONTROL 3: 3 linear non-merge commits are rejected by merge_group and still fail combined', async () => {
    repo.git('checkout', '-q', '-b', 'feature');
    repo.write('src/l1.js', lines('l1', 400)); repo.commit('commit 1');
    repo.write('src/l2.js', lines('l2', 400)); repo.commit('commit 2');
    repo.write('src/l3.js', lines('l3', 400)); repo.commit('commit 3');

    assert.equal(resolveMergeBatchChain(repo.dir, 'origin/main'), null);
    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const checks = await runPrSize(repo.dir);
    assert.ok(blockingErrors(checks).some((c) => c.name === 'pr-size:too-many-lines'));
  });

  it('NEGATIVE CONTROL 4: single 1,200-line PR still fails both normally and in a single-PR merge_group preview', async () => {
    repo.mergePr('pr-solo', ({ write }) => {
      write('src/s1.js', lines('s1', 400));
      write('src/s2.js', lines('s2', 400));
      write('src/s3.js', lines('s3', 400));
    });

    assert.equal(resolveMergeBatchChain(repo.dir, 'origin/main'), null);
    assert.ok(blockingErrors(await runPrSize(repo.dir)).some((c) => c.name === 'pr-size:too-many-lines'));

    process.env.GITHUB_EVENT_NAME = 'merge_group';
    assert.ok(blockingErrors(await runPrSize(repo.dir)).some((c) => c.name === 'pr-size:too-many-lines'));
  });

  it('NEGATIVE CONTROL 5: per-file ceiling (>500 lines) inside one PR of a merge_group batch still blocks', async () => {
    repo.mergePr('pr-1', ({ write }) => write('src/ok1.js', lines('ok1', 80)));
    const badSha = repo.mergePr('pr-2', ({ write }) => write('src/huge.js', lines('huge', 600)));
    repo.mergePr('pr-3', ({ write }) => write('src/ok3.js', lines('ok3', 80)));

    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const checks = await runPrSize(repo.dir);
    const err = blockingErrors(checks).find((c) => c.name === 'pr-size:file-too-large:src/huge.js');
    assert.ok(err, 'per-file ceiling must still block inside a merge_group batch');
    assert.equal(err.commit, badSha);
    assert.ok(err.message.includes(badSha.slice(0, 12)));
  });

  it('intermediate slices check deleted files and generated baselines at their own commit SHA, not HEAD', async () => {
    repo.write('src/legacy.js', lines('legacy', 600));
    repo.write('src/partial.js', lines('partial', 600));
    repo.commit('seed large files');
    repo.git('update-ref', 'refs/remotes/origin/main', 'HEAD');

    // PR #1 deletes legacy.js (whole-file delete -> OK), guts partial.js to 5 lines (rewrite -> BLOCKS),
    // and adds a 600-line generated baseline JSON with its generator (exempt -> OK).
    const header = '{\n  "generated": "node scripts/gen.js --write",\n  "items": [\n';
    const genBody = Array.from({ length: 600 }, (_, i) => `    ${i},`).join('\n') + '\n    999\n  ]\n}\n';
    const sha1 = repo.mergePr('pr-1', ({ write, remove }) => {
      remove('src/legacy.js');
      write('src/partial.js', lines('partial', 5));
      write('scripts/gen.js', '// generator\n');
      write('config/gen.json', header + genBody);
    });
    // PR #2 reverses working-tree visibility: re-adds legacy.js, deletes partial.js, removes gen.js/gen.json.
    repo.mergePr('pr-2', ({ write, remove }) => {
      write('src/legacy.js', lines('reborn', 10));
      remove('src/partial.js');
      remove('scripts/gen.js');
      remove('config/gen.json');
    }, undefined, undefined, 'HEAD');

    process.env.GITHUB_EVENT_NAME = 'merge_group';
    const checks = await runPrSize(repo.dir);
    const errs = blockingErrors(checks).map((c) => c.name);
    assert.deepEqual(errs, ['pr-size:file-too-large:src/partial.js']);
    assert.equal(blockingErrors(checks)[0].commit, sha1);
  });

  it('NEGATIVE CONTROL 6: getSliceDiff error fails closed with notChecked error and never emits clean PASSED summary', () => {
    const base = repo.git('rev-parse', 'HEAD');
    const sha1 = repo.mergePr('pr-1', ({ write }) => write('src/ok.js', lines('ok', 10)));
    const badSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
    assert.equal(getSliceDiff(repo.dir, sha1, badSha).ok, false);

    const runBatch = (extra = {}) => {
      const checks = [];
      const mod = new PrSizeModule();
      const result = { addCheck(name, passed, details) { checks.push({ name, passed, ...(details || {}) }); } };
      evaluateMergeBatch({
        result, projectRoot: repo.dir, batchChain: [{ sha: sha1, base }, { sha: badSha, base: sha1 }],
        allExcludes: [], thresholds: { maxFilesChangedWarning: 50, maxFilesChangedError: 100, maxLinesChangedWarning: 500, maxLinesChangedError: 1000, maxLinesPerFileWarning: 300, maxLinesPerFileError: 500, maxTopLevelDirs: 3 },
        headerRe: /^\s*\{\s*"generated"\s*:\s*"node (scripts\/[\w./-]+\.js) --write"/,
        evaluateSlice: (ctx) => mod._evaluateDiff(result, ctx),
        ...extra,
      });
      return checks;
    };

    for (const checks of [
      runBatch(),
      runBatch({ readSliceDiff: (r, b, s) => (s === badSha ? { ok: false, out: '', error: 'ENOBUFS maxBuffer exceeded' } : getSliceDiff(r, b, s)) }),
    ]) {
      const nc = checks.find((c) => c.name === `pr-size:slice-not-checked:${badSha.slice(0, 12)}`);
      assert.ok(nc && !nc.passed && nc.severity === 'error' && nc.notChecked === true, 'failed slice must block with notChecked');
      const summary = checks.find((c) => c.name === 'pr-size:summary');
      assert.ok(summary && !summary.passed && summary.severity === 'error' && summary.notChecked === true);
      assert.equal(summary.prsChecked, 1);
      assert.equal(summary.prsTotal, 2);
      assert.equal(summary.failedSlices, 1);
    }
    assert.equal(isGeneratedBaselineAtCommit(repo.dir, badSha, 'config/gen.json', /^/), false);
  });
});
