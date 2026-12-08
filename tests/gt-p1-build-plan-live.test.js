'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { PLAN_PATH } = require('../src/core/build-plan');
const { RECEIPTS_DIR, applyPlanReceipts, loadPlanReceipts, parseGitPlanCommits, deriveLivePlanStatus } = require('../src/core/build-plan-live');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts/ops/build-plan-status.js');
const NOW = Date.parse('2026-12-08T12:00:00Z');
const OPTS = { pathExists: () => true, now: NOW };

function makePlan(items) {
  return {
    plan: 'build', title: 'test plan', updated: '2026-12-01', goals: ['g'], rules: [{ id: 'R1', text: 'r' }],
    phases: [
      { id: '0', title: 'P0', gate: 'g', requiresGateEvidence: false },
      { id: '1', title: 'P1', gate: 'g', requiresGateEvidence: false },
      { id: 'F', title: 'PF', gate: 'g', requiresGateEvidence: false },
    ],
    items: items || [
      { id: 'GT-0.1', phase: '0', title: 'a', proof: 'p', status: 'in_progress', since: '2026-12-01', source: 's' },
      { id: 'GT-1.3', phase: '1', title: 'b', proof: 'p', status: 'done', source: 's', evidence: { commit: '1111111', measured: '2026-12-01 ok' } },
      { id: 'GT-F.272', phase: 'F', title: 'c', proof: 'p', status: 'open', source: 's' },
      { id: 'GT-F.263', phase: 'F', title: 'd', proof: 'p', status: 'open', source: 's' },
    ],
    decisions: [{ id: 'D-A', status: 'open', question: 'q?' }],
  };
}

const runCli = (args, cwd = ROOT) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });

function withTmpRepo(planObj, commitSubject, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p1-live-'));
  try {
    fs.mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
    fs.writeFileSync(path.join(dir, PLAN_PATH), `${JSON.stringify(planObj, null, 2)}\n`, 'utf8');
    for (const args of [['init', '--quiet'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '--quiet', '-m', commitSubject]]) {
      execFileSync('git', args, { cwd: dir });
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('applyPlanReceipts control pairs', () => {
  it('overlays valid done and in_progress receipts without mutating basePlan', () => {
    const base = makePlan();
    const snap = JSON.stringify(base);
    const res = applyPlanReceipts(base, [
      { file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'done', updated: '2026-12-08', evidence: { commit: 'abcdef12', measured: '2026-12-08 green' } } },
      { file: 'GT-1.3.json', receipt: { id: 'GT-1.3', status: 'in_progress', since: '2026-12-08', note: 'reopened' } },
    ]);
    assert.deepEqual(res.problems, []);
    assert.deepEqual(res.appliedIds, ['GT-0.1', 'GT-1.3']);
    assert.equal(res.plan.updated, '2026-12-08');
    assert.equal(res.plan.items[0].since, undefined, 'done deletes stale since');
    assert.equal(res.plan.items[1].evidence, undefined, 'leaving done deletes stale evidence');
    assert.equal(JSON.stringify(base), snap, 'basePlan must not be mutated');
  });

  it('rejects filename/id mismatch, unknown item ID, unknown key, and duplicate ID', () => {
    const res = applyPlanReceipts(makePlan(), [
      { file: 'GT-0.1.json', receipt: { id: 'GT-1.3', status: 'open' } },
      { file: 'GT-9.99.json', receipt: { id: 'GT-9.99', status: 'open' } },
      { file: 'GT-F.272.json', receipt: { id: 'GT-F.272', status: 'open', title: 'forbidden' } },
      { file: 'GT-F.263.json', receipt: { id: 'GT-F.263', status: 'open' } },
      { file: 'GT-F.263.json', receipt: { id: 'GT-F.263', status: 'open' } },
    ]);
    assert.equal(res.problems.length, 4);
    assert.match(res.problems[0], /does not match filename/);
    assert.match(res.problems[1], /does not exist in build-plan\.json/);
    assert.match(res.problems[2], /unknown key\(s\) title/);
    assert.match(res.problems[3], /duplicate receipt/);
  });

  it('rejects bad done receipt without evidence.commit and missing backticked path via validatePlan', () => {
    const noCommit = deriveLivePlanStatus(makePlan(), {
      receipts: [{ file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'done', evidence: { measured: '2026-12-08 ok' } } }],
      ...OPTS,
    });
    assert.equal(noCommit.status, 'BLOCKED');
    assert.ok(noCommit.problems.some((p) => /evidence\.commit/.test(p)));

    const badPath = deriveLivePlanStatus(
      makePlan([{ id: 'GT-0.1', phase: '0', title: 'uses `src/core/missing.js`', proof: 'p', status: 'open', source: 's' }]),
      { pathExists: () => false, now: NOW },
    );
    assert.equal(badPath.status, 'BLOCKED');
    assert.ok(badPath.problems.some((p) => /does not exist in this checkout/.test(p)));
  });
});

describe('parseGitPlanCommits and deriveLivePlanStatus drift & inFlight', () => {
  it('detects unrecorded drift, stays quiet when SHA or #PR recorded, and handles multi-ID titles', () => {
    const log = [
      'f395a43ef1e94a0fb4c272f87c0f71322726a061\t2026-12-08\tMerge pull request #11681: [GT-1.3] fix(test): speedup',
      'f395a43ef1e94a0fb4c272f87c0f71322726a061\t2026-12-08\tMerge pull request #11681: [GT-1.3] fix(test): speedup',
      'bacc68c240caf274ba425a71d7cdee9d0757aaaa\t2026-12-08\tfeat: ship [GT-F.272][GT-F.263] together (#11666)',
    ].join('\n');
    const commits = parseGitPlanCommits(log);
    assert.equal(commits.get('GT-1.3').length, 1);
    assert.equal(commits.get('GT-1.3')[0].pr, 11681);
    assert.equal(commits.get('GT-F.272')[0].pr, 11666);
    assert.equal(commits.get('GT-F.263')[0].pr, 11666);

    const drifted = deriveLivePlanStatus(makePlan(), {
      gitCommits: commits, openPrs: [{ number: 11700, title: '[GT-0.1] wip', headSha: 'deadbeef', state: 'open' }], ...OPTS,
    });
    assert.equal(drifted.status, 'PASSED');
    assert.deepEqual(drifted.drift.map((d) => d.id), ['GT-1.3', 'GT-F.272', 'GT-F.263']);
    assert.equal(drifted.inFlight['GT-0.1'][0].number, 11700);

    const quiet = deriveLivePlanStatus(makePlan(), {
      receipts: [
        { file: 'GT-1.3.json', receipt: { id: 'GT-1.3', status: 'done', evidence: { commit: 'f395a43ef', measured: '2026-12-08 green' } } },
        { file: 'GT-F.272.json', receipt: { id: 'GT-F.272', status: 'in_progress', since: '2026-12-08', note: 'merged #11666' } },
        { file: 'GT-F.263.json', receipt: { id: 'GT-F.263', status: 'in_progress', since: '2026-12-08', note: 'PR 11666 landed' } },
      ],
      gitCommits: commits, ...OPTS,
    });
    assert.deepEqual(quiet.drift, []);
  });
});

describe('loadPlanReceipts, real checkout, and CLI --compact / NOT CHECKED', () => {
  it('validates the live checkout, completes CLI --json in < 2000ms, and enforces --drift exit code', () => {
    const base = JSON.parse(fs.readFileSync(path.join(ROOT, PLAN_PATH), 'utf8'));
    const loaded = loadPlanReceipts(ROOT);
    assert.deepEqual(loaded.problems, []);
    const live = deriveLivePlanStatus(base, {
      receipts: loaded.receipts, pathExists: (p) => fs.existsSync(path.join(ROOT, p)), now: new Date(),
    });
    assert.equal(live.status, 'PASSED', live.problems.join('\n'));

    const res = runCli(['--json', '--limit', '100']);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.status, 'PASSED');
    assert.ok(parsed.durationMs < 2000, `expected < 2000ms, got ${parsed.durationMs}`);
    assert.ok(parsed.summary.counts.total > 0);

    const driftRes = runCli(['--drift', '--json', '--limit', '100']);
    const driftJson = JSON.parse(driftRes.stdout);
    assert.equal(driftRes.status, driftJson.drift.length > 0 ? 1 : 0);
  });

  it('folds valid receipt via --compact, refuses broken/non-JSON receipts with exit 2, and exits 2 without git', () => {
    const nonGit = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p1-nogit-'));
    try {
      fs.mkdirSync(path.join(nonGit, 'docs/plans'), { recursive: true });
      fs.writeFileSync(path.join(nonGit, PLAN_PATH), JSON.stringify(makePlan()), 'utf8');
      const r = runCli(['--json', '--cwd', nonGit], nonGit);
      assert.equal(r.status, 2);
      assert.equal(JSON.parse(r.stdout).status, 'NOT CHECKED');
    } finally { fs.rmSync(nonGit, { recursive: true, force: true }); }

    withTmpRepo(makePlan(), 'Merge pull request #11681: [GT-1.3] initial', (dir) => {
      const rDir = path.join(dir, RECEIPTS_DIR);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, 'README.md'), 'receipts\n', 'utf8');
      fs.writeFileSync(path.join(rDir, 'stray.txt'), 'nope\n', 'utf8');
      assert.match(loadPlanReceipts(dir).problems[0], /unexpected non-JSON file/);
      fs.unlinkSync(path.join(rDir, 'stray.txt'));

      fs.writeFileSync(path.join(rDir, 'GT-0.1.json'), JSON.stringify({ id: 'GT-0.1', status: 'done' }), 'utf8');
      const before = fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8');
      assert.equal(runCli(['--compact', '--cwd', dir], dir).status, 2, 'broken receipt refuses compact');
      assert.equal(fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8'), before, 'plan untouched on refused compact');

      fs.writeFileSync(path.join(rDir, 'GT-0.1.json'), JSON.stringify({
        id: 'GT-0.1', status: 'done', updated: '2026-12-08', evidence: { commit: 'abcdef12', measured: '2026-12-08 ok' },
      }), 'utf8');
      const ok = runCli(['--compact', '--json', '--cwd', dir], dir);
      assert.equal(ok.status, 0, ok.stderr);
      assert.deepEqual(JSON.parse(ok.stdout).compactedFiles, ['GT-0.1.json']);
      assert.equal(fs.existsSync(path.join(rDir, 'GT-0.1.json')), false);
      assert.equal(fs.existsSync(path.join(rDir, 'README.md')), true);
      assert.equal(JSON.parse(fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8')).items[0].status, 'done');
    });
  });
});
