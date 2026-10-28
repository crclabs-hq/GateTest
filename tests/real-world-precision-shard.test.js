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
const { makeTempDir } = require('./helpers/tmp-dir');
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
  it('unreadable report: not judged (NOT CHECKED), never read as a rule over-firing (PR 7014 review)', () => {
    const v = judgeRepo(gin, { blocking: 1, findings: null });
    assert.equal(v.ok, false);
    assert.equal(v.unjudged, true);
    assert.equal(v.environment, null);
    assert.match(v.note, /not measured — report unreadable\)/);
    assert.match(v.failure, /^gin: could not be measured — NOT CHECKED: report unreadable/);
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

// PR 6974 round-3 review (6f6766f3): keepReport checked existsSync then
// copied — the TOCTOU shape (CWE-367) GateTest's own raceCondition rule
// blocks, which failed the merge gate's quick self-scan. The copy is now the
// check: ENOENT means the scan wrote no report (null, said in the log); any
// other error is thrown, never read as "no report".
describe('keepReport — write the scan\'s own JSON report, no check-then-act', () => {
  const { keepReport } = require('../scripts/real-world-precision');
  const tmp = () => makeTempDir('gt-keep-');
  it('writes the report text to <reportsDir>/<repo>.json and returns the path', () => {
    const out = path.join(tmp(), 'reports');
    const dest = keepReport('{"ok":1}', { name: 'gin' }, out);
    assert.equal(dest, path.join(out, 'gin.json'));
    assert.equal(fs.readFileSync(dest, 'utf8'), '{"ok":1}');
  });
  it('a scan that wrote no report returns null and writes nothing', () => {
    const out = path.join(tmp(), 'reports');
    assert.equal(keepReport(null, { name: 'gin' }, out), null);
    assert.ok(!fs.existsSync(path.join(out, 'gin.json')));
  });
  it('a stale report committed in the clone is never kept (GT-F.28)', () => {
    const clone = tmp();
    fs.mkdirSync(path.join(clone, '.gatetest', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(clone, '.gatetest', 'reports', 'gatetest-report-latest.json'), '{"stale":1}');
    const out = path.join(tmp(), 'reports');
    assert.equal(keepReport(null, { name: 'gin' }, out), null);
    assert.ok(!fs.existsSync(path.join(out, 'gin.json')));
  });
  it('any other failure is thrown, never read as "no report"', () => {
    const out = path.join(tmp(), 'reports');
    fs.mkdirSync(path.join(out, 'gin.json'), { recursive: true }); // the destination is a directory
    assert.throws(() => keepReport('{}', { name: 'gin' }, out), (err) => err.code !== 'ENOENT');
  });
  it('the source holds no existsSync-then-act on the report (the gate\'s raceCondition rule)', () => {
    const src = fs.readFileSync(SCRIPT, 'utf8');
    const body = src.slice(src.indexOf('function keepReport('), src.indexOf('\n}\n', src.indexOf('function keepReport(')));
    assert.doesNotMatch(body, /existsSync/);
  });
});
