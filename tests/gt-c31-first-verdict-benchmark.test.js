'use strict';
/**
 * GT-C.31 benchmark & proof verification:
 * - Validates docs/proofs/gt-c31-first-verdict-proof.json against reliability-corpus/real-world.json
 *   and scripts/ops/time-to-first-verdict.js summarize().
 * - Control-pair unit tests for scripts/ops/measure-gt-c31-first-verdict.js pure helpers.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const bench = require('../scripts/ops/measure-gt-c31-first-verdict');
const ttfv = require('../scripts/ops/time-to-first-verdict');

const ROOT = path.resolve(__dirname, '..');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'gt-c31-first-verdict-proof.json');
const MANIFEST_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const SHA40_RE = /^[0-9a-f]{40}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const T0 = Date.parse('2026-12-14T12:00:00.000Z');

function makeRow(name, totalMs, { ok = true, blockingTotal = 0, unparsedFiles = 0 } = {}) {
  const repo = { name, fullName: `thirdparty/${name}`, url: `https://github.com/thirdparty/${name}.git`, sha: 'a'.repeat(40) };
  const enqueued = {
    metadata: {
      reason: 'install', suite: 'quick', tier: 'quick', installationId: 31001, defaultBranch: 'main',
      install_received_at: new Date(T0).toISOString(), enqueued_at: new Date(T0 + 50).toISOString(),
    },
  };
  const metrics = ok
    ? { ok: true, verdict: blockingTotal > 0 ? 'BLOCKED' : 'PASSED', blockingTotal, unparsedFiles, modulesTotal: 39 }
    : { ok: false, verdict: 'NOT_CHECKED', blockingTotal: null, unparsedFiles, reason: 'scan failed' };
  return bench.buildInstallScanRow(repo, enqueued, ok ? new Date(T0 + totalMs).toISOString() : null, metrics, { fetchMs: 100, scanMs: Math.max(0, totalMs - 150), cached: false });
}

describe('GT-C.31 proof artifact (3 real pinned third-party repos)', () => {
  it('exists, pins >= 3 distinct real-world manifest repos, and proves p50 < 60s with 0 blocking FPs', () => {
    assert.ok(fs.existsSync(PROOF_PATH), `missing proof artifact: ${PROOF_PATH}`);
    const proof = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const byName = new Map(manifest.repos.map((r) => [r.name, r]));

    assert.equal(proof.planRow, 'GT-C.31');
    assert.equal(proof.status, 'MEASURED');
    assert.equal(proof.withinTarget, true);
    assert.equal(proof.targetP50_ms, ttfv.TARGET_P50_MS);
    assert.equal(proof.blockingTotal, 0);
    assert.equal(proof.unparsedFiles, 0);
    assert.deepEqual(proof.incompleteRepos, []);
    assert.ok(Array.isArray(proof.repos) && proof.repos.length >= 3, 'requires >= 3 real third-party repos');

    const distinct = new Set();
    for (const r of proof.repos) {
      const m = byName.get(r.name);
      assert.ok(m, `proof repo "${r.name}" must exist in reliability-corpus/real-world.json`);
      assert.match(r.sha, SHA40_RE);
      assert.equal(r.sha, m.sha.toLowerCase(), `SHA mismatch for ${r.name}`);
      assert.equal(r.url, m.url, `URL mismatch for ${r.name}`);
      assert.equal(r.status, 'MEASURED');
      assert.equal(r.verdict, 'PASSED');
      assert.equal(r.blockingTotal, 0, `${r.name} must have 0 blocking FPs`);
      assert.equal(r.unparsedFiles, 0, `${r.name} must have 0 unparsed files`);
      assert.ok(typeof r.timings.total_ms === 'number' && r.timings.total_ms > 0 && r.timings.total_ms < 60000);
      assert.equal(r.metadata.reason, 'install');
      assert.equal(r.metadata.suite, 'quick');
      for (const k of ['install_received_at', 'enqueued_at', 'first_verdict_at']) assert.match(r.metadata[k], ISO_RE);
      const [rec, enq, fin] = ['install_received_at', 'enqueued_at', 'first_verdict_at'].map((k) => Date.parse(r.metadata[k]));
      assert.ok(rec <= enq && enq <= fin, `${r.name} timestamps must be monotonic`);
      distinct.add(r.repository);
    }
    assert.ok(distinct.size >= 3, 'all 3 proof repos must be distinct');

    const recomputed = ttfv.summarize(proof.repos.map((r) => ({ metadata: r.metadata })));
    assert.equal(recomputed.status, 'MEASURED');
    assert.equal(recomputed.counted, proof.repos.length);
    assert.equal(recomputed.unusable, 0);
    assert.ok(recomputed.p50_ms < 60000, `expected p50 < 60000ms, got ${recomputed.p50_ms}`);
    assert.equal(recomputed.withinTarget, true);
    assert.equal(proof.summary.p50_ms, recomputed.p50_ms);
    assert.equal(proof.summary.p90_ms, recomputed.p90_ms);
  });
});

describe('measure-gt-c31-first-verdict pure helpers (positive & negative controls)', () => {
  it('selectManifestRepos validates >= 3 pinned repos and rejects invalid inputs', () => {
    const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
    const repos = bench.selectManifestRepos(manifest, ['express', 'flask', 'fastify']);
    assert.deepEqual(repos.map((r) => r.fullName), ['expressjs/express', 'pallets/flask', 'fastify/fastify']);
    assert.throws(() => bench.selectManifestRepos(manifest, ['express', 'flask']), /At least 3 distinct/);
    assert.throws(() => bench.selectManifestRepos(manifest, ['express', 'flask', 'nonexistent']), /not found/);
    assert.throws(() => bench.selectManifestRepos({ repos: [{ name: 'a', url: 'https://github.com/o/a.git', sha: 'short' }] }, ['a']), /invalid pinned SHA/);
  });

  it('extractScanMetrics accepts clean PASSED control and rejects unparsed/crashed/NOT_CHECKED', () => {
    const clean = bench.extractScanMetrics({
      gateStatus: 'PASSED', passed: true, counts: { blocking: 0, errors: 0, warnings: 0, notes: 0 },
      modules: { total: 39, passed: 39 }, notChecked: [], notCheckedModules: [], duration: 1200,
    }, 0);
    assert.equal(clean.ok, true);
    assert.equal(clean.blockingTotal, 0);
    assert.equal(clean.unparsedFiles, 0);

    const withUnparsed = bench.extractScanMetrics({ gateStatus: 'PASSED', passed: true, counts: { blocking: 0 }, notChecked: [{ path: 'src/broken.js', bytes: 9999999 }], notCheckedModules: [] }, 0);
    assert.equal(withUnparsed.ok, false);
    assert.equal(withUnparsed.unparsedFiles, 1);

    const crashed = bench.extractScanMetrics({ gateStatus: 'PASSED', passed: true, counts: { blocking: 0 }, notChecked: [], notCheckedModules: [{ module: 'syntax', error: 'boom' }] }, 0);
    assert.equal(crashed.ok, false);
    assert.equal(bench.extractScanMetrics({ gateStatus: 'NOT_CHECKED', passed: false, nothingChecked: true, counts: { blocking: 0 } }, 3).ok, false);
    assert.equal(bench.extractScanMetrics({ gateStatus: 'PARTIAL', passed: false, budgetLimited: true, counts: { blocking: 0 } }, 0).ok, false);
  });

  it('evaluateBenchmark passes <60s control, fails >=60s control, and marks incomplete as NOT CHECKED', () => {
    const fast = bench.evaluateBenchmark([makeRow('a', 2000), makeRow('b', 3500), makeRow('c', 5000)]);
    assert.equal(fast.status, 'MEASURED');
    assert.equal(fast.withinTarget, true);
    assert.equal(fast.exitCode, 0);
    assert.equal(fast.summary.p50_ms, 3500);

    const slow = bench.evaluateBenchmark([makeRow('a', 55000), makeRow('b', 62000), makeRow('c', 75000)]);
    assert.equal(slow.status, 'FAILED');
    assert.equal(slow.withinTarget, false);
    assert.equal(slow.exitCode, 1);

    const incomplete = bench.evaluateBenchmark([makeRow('a', 2000), makeRow('b', 3000), makeRow('c', 4000, { ok: false })]);
    assert.equal(incomplete.status, 'NOT CHECKED');
    assert.equal(incomplete.withinTarget, false);
    assert.equal(incomplete.exitCode, 2);
    assert.deepEqual(incomplete.incompleteRepos, ['c']);
  });

  it('parseArgs parses valid flags and rejects unknown flags', () => {
    const parsed = bench.parseArgs(['--out', 'out.json', '--cache-dir=/tmp/c', '--repos=express,flask,fastify', '--keep']);
    assert.equal(parsed.out, 'out.json');
    assert.equal(parsed.cacheDir, '/tmp/c');
    assert.deepEqual(parsed.repos, ['express', 'flask', 'fastify']);
    assert.equal(parsed.keep, true);
    assert.throws(() => bench.parseArgs(['--bogus']), /Unknown option/);
  });
});
