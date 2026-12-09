'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { PLAN_PATH } = require('../src/core/build-plan');
const { RECEIPTS_DIR, applyPlanReceipts, loadPlanReceipts, parseGitPlanCommits, deriveLivePlanStatus } = require('../src/core/build-plan-live');
const { readGitLog, compactReceipts } = require('../scripts/ops/build-plan-status');
const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts/ops/build-plan-status.js');
const NOW = Date.parse('2026-12-08T12:00:00Z');
const OPTS = { pathExists: () => true, now: NOW };
const runCli = (args, cwd = ROOT) => spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: 'utf8' });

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
function withTmpRepo(planText, commitSubject, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-p1-live-'));
  try {
    fs.mkdirSync(path.join(dir, 'docs/plans'), { recursive: true });
    fs.writeFileSync(path.join(dir, PLAN_PATH), typeof planText === 'string' ? planText : `${JSON.stringify(planText, null, 2)}\n`, 'utf8');
    for (const a of [['init', '--quiet'], ['config', 'user.email', 't@e.co'], ['config', 'user.name', 'T'], ['add', '.'], ['commit', '--quiet', '-m', commitSubject]]) execFileSync('git', a, { cwd: dir });
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('applyPlanReceipts and three-state honesty control pairs', () => {
  it('overlays valid receipts without mutating basePlan and rejects invalid/proto keys', () => {
    const base = makePlan();
    const snap = JSON.stringify(base);
    const res = applyPlanReceipts(base, [
      { file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'done', updated: '2026-12-08', evidence: { commit: 'abcdef12', measured: '2026-12-08 green' } } },
      { file: 'GT-1.3.json', receipt: { id: 'GT-1.3', status: 'in_progress', since: '2026-12-08', note: 'reopened' } },
    ]);
    assert.deepEqual(res.problems, []);
    assert.deepEqual(res.appliedIds, ['GT-0.1', 'GT-1.3']);
    assert.equal(res.plan.items[0].since, undefined);
    assert.equal(res.plan.items[1].evidence, undefined);
    assert.equal(JSON.stringify(base), snap);

    const bad = applyPlanReceipts(makePlan(), [
      { file: 'GT-0.1.json', receipt: { id: 'GT-1.3', status: 'open' } },
      { file: 'GT-9.99.json', receipt: { id: 'GT-9.99', status: 'open' } },
      { file: 'GT-F.272.json', receipt: { id: 'GT-F.272', status: 'open', title: 'forbidden' } },
      { file: 'GT-F.263.json', receipt: JSON.parse('{"id":"GT-F.263","status":"done","evidence":{"commit":"abcdef1","measured":"2026-12-08 ok","__proto__":{}}}') },
      { file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'open' } },
      { file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'open' } },
    ]);
    assert.equal(bad.problems.length, 5);
    assert.match(bad.problems[3], /unknown evidence key/);
    assert.match(bad.problems[4], /duplicate receipt/);
  });

  it('distinguishes NOT CHECKED from BLOCKED and tracks driftChecked honestly', () => {
    const unchecked = deriveLivePlanStatus(makePlan(), {});
    assert.equal(unchecked.status, 'NOT CHECKED');
    assert.equal(unchecked.driftChecked, false);
    const noCommit = deriveLivePlanStatus(makePlan(), {
      receipts: [{ file: 'GT-0.1.json', receipt: { id: 'GT-0.1', status: 'done', evidence: { measured: '2026-12-08 ok' } } }], ...OPTS,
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

describe('parseGitPlanCommits, drift boundaries, and readGitLog safety', () => {
  it('enforces leading/trailing boundaries on #PR, PR N, and hex SHAs, plus multi-ID titles', () => {
    const log = [
      'f395a43ef1e94a0fb4c272f87c0f71322726a061\t2026-12-08\tMerge pull request #11681: [GT-1.3] fix(test): speedup',
      'bacc68c240caf274ba425a71d7cdee9d0757aaaa\t2026-12-08\tfeat: ship [GT-F.272][GT-F.263] together (#11666)',
    ].join('\n');
    const commits = parseGitPlanCommits(log);
    const nearMiss = deriveLivePlanStatus(makePlan(), {
      receipts: [{ file: 'GT-1.3.json', receipt: { id: 'GT-1.3', status: 'in_progress', since: '2026-12-08', note: 'tallrig:#11681 item#11681 af395a43ef f395a43ef0' } }],
      gitCommits: commits, openPrs: [{ number: 11700, title: '[GT-0.1] wip', headSha: 'deadbeef', state: 'open' }], ...OPTS,
    });
    assert.equal(nearMiss.driftChecked, true);
    assert.deepEqual(nearMiss.drift.map((d) => d.id), ['GT-1.3', 'GT-F.272', 'GT-F.263']);
    assert.equal(nearMiss.inFlight['GT-0.1'][0].number, 11700);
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

  it('rejects git flag injection and out-of-range limits in readGitLog', () => {
    for (const bad of ['--exec=id', 'main..--evil', 'HEAD@{0}', 'a b', 'HEAD...main']) assert.throws(() => readGitLog(ROOT, { limit: 10, since: bad }), /unsafe git/);
    assert.throws(() => readGitLog(ROOT, { limit: 0 }), /--limit/);
    assert.throws(() => readGitLog(ROOT, { limit: 10001 }), /--limit/);
  });
});

describe('real checkout, EACCES handling, and compact formatting regression', () => {
  it('validates live checkout < 2000ms, preserves compact real build-plan.json format on --compact, and handles EACCES', () => {
    const res = runCli(['--json', '--limit', '100']);
    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.status, 'PASSED');
    assert.equal(parsed.driftChecked, true);
    assert.ok(parsed.durationMs < 2000, `expected < 2000ms, got ${parsed.durationMs}`);
    const driftRes = runCli(['--drift', '--json', '--limit', '100']);
    assert.equal(driftRes.status, JSON.parse(driftRes.stdout).drift.length > 0 ? 1 : 0);

    const realRaw = fs.readFileSync(path.join(ROOT, PLAN_PATH), 'utf8');
    withTmpRepo(realRaw, 'seed real plan', (dir) => {
      const rDir = path.join(dir, RECEIPTS_DIR);
      fs.mkdirSync(rDir, { recursive: true });
      fs.writeFileSync(path.join(rDir, 'GT-0.5.json'), JSON.stringify({ id: 'GT-0.5', status: 'open', note: 'compact-check' }), 'utf8');
      const applied = applyPlanReceipts(JSON.parse(realRaw), loadPlanReceipts(dir).receipts);
      assert.deepEqual(applied.problems, []);
      compactReceipts(dir, applied.plan, ['GT-0.5.json']);
      const before = realRaw.split('\n').filter(Boolean);
      const after = fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8').split('\n').filter(Boolean);
      assert.equal(after.length, before.length, 'must preserve compact 1-line-per-item layout');
      assert.ok(after.filter((l, i) => l !== before[i]).length <= 2, 'must change <= 2 lines');
      assert.equal(fs.existsSync(path.join(rDir, 'GT-0.5.json')), false);
      if (process.getuid && process.getuid() !== 0) {
        fs.chmodSync(rDir, 0o000);
        try { assert.match(loadPlanReceipts(dir).problems[0], /^NOT CHECKED: could not read receipts dir/); } finally { fs.chmodSync(rDir, 0o755); }
      }
    });
  });

  it('refuses broken receipt via CLI --compact with exit 2 and returns NOT CHECKED without git', () => {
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
      fs.writeFileSync(path.join(rDir, 'README.md'), 'ok\n', 'utf8');
      fs.writeFileSync(path.join(rDir, 'GT-0.1.json'), JSON.stringify({ id: 'GT-0.1', status: 'done' }), 'utf8');
      const before = fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8');
      assert.equal(runCli(['--compact', '--cwd', dir], dir).status, 2);
      assert.equal(fs.readFileSync(path.join(dir, PLAN_PATH), 'utf8'), before);
      fs.writeFileSync(path.join(rDir, 'GT-0.1.json'), JSON.stringify({ id: 'GT-0.1', status: 'done', updated: '2026-12-08', evidence: { commit: 'abcdef12', measured: '2026-12-08 ok' } }), 'utf8');
      const ok = runCli(['--compact', '--json', '--cwd', dir], dir);
      assert.equal(ok.status, 0, ok.stderr);
      assert.deepEqual(JSON.parse(ok.stdout).compactedFiles, ['GT-0.1.json']);
      assert.equal(fs.existsSync(path.join(rDir, 'README.md')), true);
    });
  });
});
