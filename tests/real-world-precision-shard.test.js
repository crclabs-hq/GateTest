'use strict';

// =============================================================================
// scripts/real-world-precision.js --shard i/n — the corpus split across steps
// =============================================================================
// Gluecron caps a step at 30 minutes; the whole 20-repo corpus took ~12 min on
// a 4-vCPU box on 2026-10-24, which is too close to the cap for a nightly on
// a slower executor. So .gluecron/workflows/precision.yml runs the corpus as
// N shard steps. The split must be deterministic (the same manifest always
// gives the same shards), complete (every repo in exactly one shard) and
// order-preserving, and a shard JSON must let scripts/ops/precision-verdict.js
// tell MEASURED from NOT CHECKED. A ratchet needs the whole corpus, so
// --ratchet refuses --shard before a single clone.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { shardOf, parseShard, judgeRepo, MANIFEST } = require('../scripts/real-world-precision');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'real-world-precision.js');
const repos = (n) => Array.from({ length: n }, (_, i) => ({ name: `r${i + 1}` }));

describe('shardOf — deterministic, complete, order-preserving', () => {
  it('round-robin by manifest position: 1/3 of seven is positions 1, 4, 7', () => {
    assert.deepEqual(shardOf(repos(7), 1, 3).map((r) => r.name), ['r1', 'r4', 'r7']);
    assert.deepEqual(shardOf(repos(7), 2, 3).map((r) => r.name), ['r2', 'r5']);
    assert.deepEqual(shardOf(repos(7), 3, 3).map((r) => r.name), ['r3', 'r6']);
  });
  it('every repo lands in exactly one shard, for every shard count up to the corpus size', () => {
    const all = repos(20);
    for (let n = 1; n <= 20; n += 1) {
      const seen = new Map();
      for (let i = 1; i <= n; i += 1) {
        for (const r of shardOf(all, i, n)) seen.set(r.name, (seen.get(r.name) || 0) + 1);
      }
      assert.equal(seen.size, 20, `n=${n}: every repo present`);
      assert.ok([...seen.values()].every((c) => c === 1), `n=${n}: no repo twice`);
    }
  });
  it('1/1 is the whole manifest in order (the un-sharded run is the same split)', () => {
    assert.deepEqual(shardOf(repos(5), 1, 1).map((r) => r.name), ['r1', 'r2', 'r3', 'r4', 'r5']);
  });
  it('a shard beyond the corpus size is empty, never an error: the caller must say so', () => {
    assert.deepEqual(shardOf(repos(2), 3, 3), []);
  });
  it('the real manifest: NodeGoat (the recall floor) is in exactly one of three shards', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST, 'utf8'));
    const holders = [1, 2, 3].filter((i) => shardOf(manifest.repos, i, 3).some((r) => r.name === 'NodeGoat'));
    assert.equal(holders.length, 1);
  });
});

describe('parseShard — "i/n", 1-based, both positive, i <= n', () => {
  it('accepts the real shapes', () => {
    assert.deepEqual(parseShard('1/3'), { index: 1, of: 3 });
    assert.deepEqual(parseShard('3/3'), { index: 3, of: 3 });
    assert.deepEqual(parseShard('1/1'), { index: 1, of: 1 });
  });
  it('refuses every malformed shape with a reason (never a silent whole-corpus run)', () => {
    for (const bad of ['0/3', '4/3', '1/0', '-1/3', '1', '1/', '/3', 'a/b', '1.5/3', '', undefined, '1/3/2', ' 1/3']) {
      assert.throws(() => parseShard(bad), /--shard/, String(bad));
    }
  });
});

describe('judgeRepo — one repo\'s verdict from its blocking count and findings (pure)', () => {
  const gin = { name: 'gin', maxBlocking: 0 };
  it('the gin case: the environment finding is reported, not judged — ok against a ceiling of 0', () => {
    const v = judgeRepo(gin, { blocking: 1, findings: [{ rule: 'unit-tests:run' }] });
    assert.equal(v.ok, true);
    assert.equal(v.blocking, 0);
    assert.equal(v.environment, 1);
    assert.equal(v.live, 0);
    assert.equal(v.failure, null);
    assert.match(v.note, /\+ 1 environment finding \(unit-tests:run, not judged\)/);
    assert.doesNotMatch(v.note, /live-advisory/);
  });
  it('control: a rule finding on gin still breaches the ceiling and names the fix', () => {
    const v = judgeRepo(gin, { blocking: 1, findings: [{ rule: 'go:ignored-error' }] });
    assert.equal(v.ok, false);
    assert.equal(v.blocking, 1);
    assert.match(v.failure, /gin: 1 blocking findings, ceiling is 0.*do not raise the ceiling/);
  });
  it('both notes print when both kinds are present; the floor is judged on rule findings only', () => {
    const goat = { name: 'NodeGoat', minBlocking: 40 };
    const findings = [...Array(41).fill({ rule: 'security:eval' }), ...Array(12).fill({ rule: 'security:npm-audit:x' }), { rule: 'unit-tests:run' }];
    const v = judgeRepo(goat, { blocking: 54, findings });
    assert.equal(v.ok, true);
    assert.equal(v.blocking, 41);
    assert.match(v.note, /\+ 12 live-advisory findings \(npm audit, not judged\) \+ 1 environment finding \(unit-tests:run, not judged\)/);
    const dropped = judgeRepo(goat, { blocking: 52, findings: findings.slice(2) });
    assert.equal(dropped.ok, false);
    assert.match(dropped.failure, /only 39 blocking findings, floor is 40/);
  });
  it('unreadable report: everything is counted and the note says so', () => {
    const v = judgeRepo(gin, { blocking: 1, findings: null });
    assert.equal(v.ok, false);
    assert.equal(v.environment, null);
    assert.match(v.note, /not measured — report unreadable, all counted/);
  });
});

describe('the CLI refuses a shard it cannot honour, before any clone', () => {
  const run = (args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 30_000 });
  it('--ratchet with --shard: a ratchet needs the whole corpus (exit 2)', () => {
    const r = run(['--ratchet', '--shard', '1/3']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--ratchet needs the whole corpus/);
    assert.doesNotMatch(r.stdout, /--- /, 'no repo was started');
  });
  it('--repo with --shard: a shard is a split of the manifest, not of a filter (exit 2)', () => {
    const r = run(['--repo', 'express', '--shard', '1/3']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--shard cannot be combined with --repo/);
  });
  it('a malformed --shard is exit 2 with the reason', () => {
    const r = run(['--shard', '4/3']);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, /--shard/);
  });
});
