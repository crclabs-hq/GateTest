'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const BENCH_PATH = path.resolve(__dirname, '../benchmarks/sovereign-suite-benchmark.mjs');

function listBenchTempDirs() {
  return fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('gt-sovereign-bench-'));
}

describe('sovereign-suite-benchmark v2', () => {
  it('runs runSovereignSuiteBenchmark() with PASSED verdict, zero FP/FN/crashes, and all 4 tracks', async () => {
    const mod = await import(pathToFileURL(BENCH_PATH).href);
    const beforeTemps = new Set(listBenchTempDirs());
    const report = mod.runSovereignSuiteBenchmark();
    const leakedTemps = listBenchTempDirs().filter((name) => !beforeTemps.has(name));

    assert.equal(leakedTemps.length, 0, `leaked temp dirs: ${leakedTemps.join(', ')}`);
    assert.equal(report.schemaVersion, 1);
    assert.equal(typeof report.commitSha, 'string');
    assert.ok(report.commitSha.length > 0);
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.totals.fp, 0);
    assert.equal(report.totals.fn, 0);
    assert.equal(report.totals.crashes, 0);
    assert.ok(report.totals.tp >= 18, `expected >= 18 TPs, got ${report.totals.tp}`);
    assert.ok(report.totals.tn >= 18, `expected >= 18 TNs, got ${report.totals.tn}`);
    assert.equal(typeof report.elapsedMs, 'number');
    assert.ok(report.elapsedMs >= 0);
    assert.equal(typeof report.p95Ms, 'number');
    assert.ok(report.p95Ms >= 0);

    const trackNames = ['polyglotProvers', 'compliancePosture', 'staticConsolePortal', 'commercialPacks'];
    for (const name of trackNames) {
      const tr = report.tracks[name];
      assert.ok(tr, `missing benchmark track: ${name}`);
      assert.equal(typeof tr.elapsedMs, 'number');
      assert.ok(tr.elapsedMs >= 0);
      assert.equal(tr.fp, 0, `${name} had FP=${tr.fp}`);
      assert.equal(tr.fn, 0, `${name} had FN=${tr.fn}`);
      assert.equal(tr.crashes, 0, `${name} had crashes=${tr.crashes}`);
    }

    assert.equal(Object.keys(report.tracks.polyglotProvers.provers).length, 10);
    assert.equal(Object.keys(report.tracks.compliancePosture.checks).length, 4);
    assert.equal(report.tracks.staticConsolePortal.hasScriptTag, false);
    assert.equal(report.tracks.staticConsolePortal.hasLoopbackUrl, false);
    assert.ok(report.tracks.staticConsolePortal.snapshotBytes > 0);
    assert.ok(report.tracks.staticConsolePortal.portalBytes > 0);
    assert.equal(Object.keys(report.tracks.commercialPacks.packs).length, 4);
  });

  it('CLI --json --out writes valid JSON, exits 0, and leaks zero temp directories', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bench-cli-test-'));
    const outFile = path.join(tmpDir, 'bench.json');
    const beforeTemps = new Set(listBenchTempDirs());
    try {
      const run = spawnSync(process.execPath, [BENCH_PATH, '--json', '--out', outFile], {
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.equal(run.status, 0, `CLI exited ${run.status}: ${run.stderr}`);

      const stdoutJson = JSON.parse(run.stdout);
      const fileJson = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      assert.equal(stdoutJson.verdict, 'PASSED');
      assert.equal(fileJson.verdict, 'PASSED');
      assert.equal(fileJson.totals.fp, 0);
      assert.equal(fileJson.totals.fn, 0);
      assert.equal(fileJson.totals.crashes, 0);
      assert.equal(fileJson.schemaVersion, 1);

      const leakedTemps = listBenchTempDirs().filter((name) => !beforeTemps.has(name));
      assert.equal(leakedTemps.length, 0, `CLI leaked temp dirs: ${leakedTemps.join(', ')}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('adversarial control: refuses symlinked --out path with non-zero exit', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bench-sym-test-'));
    const victimFile = path.join(tmpDir, 'victim.json');
    const linkFile = path.join(tmpDir, 'bench-link.json');
    fs.writeFileSync(victimFile, '{"sentinel":true}\n', 'utf8');
    fs.symlinkSync(victimFile, linkFile);
    try {
      const run = spawnSync(process.execPath, [BENCH_PATH, '--json', '--out', linkFile], {
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.notEqual(run.status, 0, 'expected non-zero exit when --out is a symlink');
      assert.match(run.stderr, /symlink/i);
      assert.equal(fs.readFileSync(victimFile, 'utf8'), '{"sentinel":true}\n');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
