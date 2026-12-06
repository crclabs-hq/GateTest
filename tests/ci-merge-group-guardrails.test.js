'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const VERIFIER = path.join(ROOT, 'scripts', 'ci', 'verify-merge-group-guardrails.mjs');
const BUILD_SCRIPT = path.join(ROOT, 'scripts', 'build-goal-proof.mjs');
const ENFORCE_SCRIPT = path.join(ROOT, 'scripts', 'enforce-goal-guardrails.mjs');
const PROOF_FILES = [
  'wave1-3-external-proof.json',
  'precision-proof.json',
  'sovereign-calibration-proof.json',
  'unseen-repo-pilot-proof.json',
  'cve-harvest-scorecard.json',
];

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Bot',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Bot',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

function makeFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mg-guardrails-'));
  git(dir, ['init', '-b', 'main']);
  fs.mkdirSync(path.join(dir, 'artifacts'), { recursive: true });
  for (const name of PROOF_FILES) {
    fs.copyFileSync(path.join(ROOT, 'artifacts', name), path.join(dir, 'artifacts', name));
  }
  fs.writeFileSync(path.join(dir, 'README.md'), '# fixture\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', 'chore: initial base']);
  const baseSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['update-ref', 'refs/remotes/origin/main', baseSha]);
  return { dir, baseSha };
}

function writeSizedFiles(dir, prefix, lineCount) {
  // Split across <= 350-line files so G11's 500-line per-file limit never masks G7.
  let remaining = lineCount;
  let idx = 1;
  while (remaining > 0) {
    const chunk = Math.min(remaining, 300);
    const body = Array.from({ length: chunk }, (_, i) => `export const v_${prefix}_${idx}_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, `${prefix}-${idx}.js`), body, 'utf8');
    remaining -= chunk;
    idx += 1;
  }
}

function addPrMerge(dir, branchName, prefix, lineCount, commitMsg) {
  const parentSha = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '-b', branchName, 'origin/main']);
  writeSizedFiles(dir, prefix, lineCount);
  git(dir, ['add', '.']);
  git(dir, ['commit', '-m', commitMsg]);
  const prHead = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['checkout', '--detach', parentSha]);
  git(dir, ['merge', '--no-ff', prHead, '-m', `Merge pull request #${branchName}`]);
}

function runVerifier(cwd, eventEnv = {}) {
  const env = { ...process.env };
  delete env.GITHUB_EVENT_NAME;
  delete env.MERJAX_EVENT_NAME;
  delete env.GLUECRON_EVENT_NAME; // retired-ok: clear compatibility alias in test env
  Object.assign(env, eventEnv);
  return spawnSync(
    process.execPath,
    [VERIFIER, '--base=origin/main', `--cwd=${cwd}`, `--build-script=${BUILD_SCRIPT}`, `--enforce-script=${ENFORCE_SCRIPT}`],
    { cwd, encoding: 'utf8', env },
  );
}

describe('scripts/ci/verify-merge-group-guardrails.mjs — control pairs', () => {
  it('pull_request still enforces G7 <= 500 net LOC strictly (positive + justified controls)', () => {
    const { dir } = makeFixtureRepo();
    try {
      git(dir, ['checkout', '-b', 'feat/over-500']);
      writeSizedFiles(dir, 'pr_big', 600);
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'feat: add 600 lines without justification']);

      const blocked = runVerifier(dir, { GITHUB_EVENT_NAME: 'pull_request' });
      assert.notEqual(blocked.status, 0, 'pull_request > 500 LOC without Loc-Justification must block');
      assert.match(blocked.stdout + blocked.stderr, /G7:SUBTRACTION/);

      git(dir, ['commit', '--amend', '-m', 'feat: add 600 lines\n\nLoc-Justification: verified test fixture']);
      const passed = runVerifier(dir, { GITHUB_EVENT_NAME: 'pull_request' });
      assert.equal(passed.status, 0, `pull_request with Loc-Justification should pass: ${passed.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merge_group multi-PR batch passes when every PR is <= 500 LOC even though combined net LOC > 500', () => {
    const { dir } = makeFixtureRepo();
    try {
      addPrMerge(dir, 'pr-1', 'batch_a', 300, 'feat: batch PR 1 (300 LOC)');
      addPrMerge(dir, 'pr-2', 'batch_b', 300, 'feat: batch PR 2 (300 LOC)');
      addPrMerge(dir, 'pr-3', 'batch_c', 300, 'feat: batch PR 3 (300 LOC)');

      // Under pull_request, the combined +900 LOC diff MUST still fail G7.
      const asPr = runVerifier(dir, { GITHUB_EVENT_NAME: 'pull_request' });
      assert.notEqual(asPr.status, 0, 'combined 900 LOC must fail under pull_request');
      assert.match(asPr.stdout + asPr.stderr, /G7:SUBTRACTION/);

      // Under merge_group (GITHUB_EVENT_NAME and MERJAX_EVENT_NAME), all 3 PRs pass individually.
      const asGhMg = runVerifier(dir, { GITHUB_EVENT_NAME: 'merge_group' });
      assert.equal(asGhMg.status, 0, `merge_group batch should pass:\n${asGhMg.stdout}\n${asGhMg.stderr}`);
      assert.match(asGhMg.stdout, /merge_group batch PASSED \(3\/3 PRs verified\)/);

      const asMerjaxMg = runVerifier(dir, { MERJAX_EVENT_NAME: 'merge_group' });
      assert.equal(asMerjaxMg.status, 0, `MERJAX_EVENT_NAME=merge_group batch should pass:\n${asMerjaxMg.stderr}`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merge_group still blocks if a single PR inside the batch exceeds 500 LOC without Loc-Justification', () => {
    const { dir } = makeFixtureRepo();
    try {
      addPrMerge(dir, 'pr-ok', 'good', 250, 'feat: compliant PR');
      addPrMerge(dir, 'pr-bad', 'oversized', 600, 'feat: oversized PR without justification');

      const res = runVerifier(dir, { GITHUB_EVENT_NAME: 'merge_group' });
      assert.notEqual(res.status, 0, 'batch containing an oversized PR must block');
      assert.match(res.stdout + res.stderr, /G7:SUBTRACTION/);
      assert.match(res.stderr, /merge_group batch BLOCKED on PR 2\/2/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('merge_group still enforces G7 on single-PR previews and rejects linear non-merge commit chains', () => {
    const { dir } = makeFixtureRepo();
    try {
      // Two linear commits (NOT merge commits) summing to 600 LOC must NOT trigger batch splitting.
      git(dir, ['checkout', '-b', 'linear-spoof']);
      writeSizedFiles(dir, 'lin_a', 300);
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'feat: linear commit 1']);
      writeSizedFiles(dir, 'lin_b', 300);
      git(dir, ['add', '.']);
      git(dir, ['commit', '-m', 'feat: linear commit 2']);

      const linearRes = runVerifier(dir, { GITHUB_EVENT_NAME: 'merge_group' });
      assert.notEqual(linearRes.status, 0, 'linear non-merge commits must not bypass single-PR G7 cap');
      assert.match(linearRes.stdout + linearRes.stderr, /G7:SUBTRACTION/);

      // Single-PR merge preview exceeding 500 LOC must also block.
      git(dir, ['checkout', '--detach', 'origin/main']);
      addPrMerge(dir, 'single-big', 'single', 600, 'feat: single oversized PR');
      const singleRes = runVerifier(dir, { GITHUB_EVENT_NAME: 'merge_group' });
      assert.notEqual(singleRes.status, 0, 'single-PR merge_group preview > 500 LOC must block');
      assert.match(singleRes.stdout + singleRes.stderr, /G7:SUBTRACTION/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
