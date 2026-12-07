'use strict';

/**
 * Committed inputs never move with --report-dir (2026-10-28).
 *
 * The defect, proved by a reviewer on a fixture: `.gatetest/baseline.json`
 * was resolved through `resolveMemoryRoot`, which follows `--report-dir`. The
 * default run gave `GATE: PASSED, Errors: 0` ("4 pre-existing finding(s)
 * baselined"); the same repo with `--report-dir <fresh>` gave `GATE: BLOCKED,
 * Errors: 1`. Every CI that passed the flag lost its committed baseline,
 * against the header of `src/core/report-paths.js` ("committed inputs never
 * move").
 *
 * The split these tests pin (the one statement is `report-paths.js` THE SPLIT):
 *   committed input  -> `<project>/.gatetest`, read AND written, never moves
 *   generated output -> follows --report-dir
 *   seeds (memory.json, memory/false-positives.json) -> written under the
 *     artifact root, read from it, else from the committed copy
 *
 * Control pairs: every "moves" assertion has the "stays" assertion beside it,
 * and the report-dir run proves the reports DID land in the report dir, so a
 * run that wrote nothing cannot pass for "the baseline was honoured".
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { makeTempDir, tempDirEnv } = require('./helpers/tmp-dir');
const { walk } = require('./helpers/report-dir-fixtures');
const paths = require('../src/core/report-paths');
const baseline = require('../src/core/baseline');
const persistentMemory = require('../src/core/persistent-memory');
const noiseModel = require('../src/core/noise-model');
const { MemoryStore } = require('../src/core/memory');
const { loadAcceptedRisks, saveAcceptedRisks } = require('../src/core/accept-risk');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest.js');
const LATEST = paths.LATEST_JSON_REPORT;

/** A project with exactly one blocking `security` finding (an eval of input). */
function project() {
  const root = makeTempDir('gt-baseline-rd-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"baseline-rd","version":"1.0.0"}\n');
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'a.js'), "'use strict';\nfunction run(input) { return eval(input); }\nmodule.exports = { run };\n");
  return root;
}

function scan(root, extraArgs = [], extraEnv = {}) {
  const base = { ...process.env };
  delete base.GATETEST_REPORT_DIR;
  delete base.GATETEST_NO_ARTIFACTS;
  const env = { ...base, ...tempDirEnv(makeTempDir('gt-baseline-rd-tmp-')), GATETEST_NO_TELEMETRY: '1', ...extraEnv };
  const r = spawnSync(process.execPath, [BIN, '--project', root, '--module', 'security', '--no-enforce-standing', ...extraArgs], {
    env, encoding: 'utf8', timeout: 90000,
  });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function summaryOf(reportDir) {
  return JSON.parse(fs.readFileSync(path.join(reportDir, LATEST), 'utf8')).summary;
}

/** A repo as cloned: the baseline is committed, nothing GateTest generated is. */
function projectWithCommittedBaseline() {
  const root = project();
  const cap = scan(root, ['--baseline']);
  assert.equal(cap.status, 0, cap.out);
  fs.rmSync(path.join(root, '.gatetest', 'reports'), { recursive: true, force: true });
  assert.deepEqual(walk(path.join(root, '.gatetest')), ['baseline.json'], 'fixture: only the committed input remains');
  return root;
}

describe('a committed baseline is honoured with and without --report-dir', () => {
  it('same verdict, same baselined count; the reports land in the report dir', () => {
    const root = projectWithCommittedBaseline();
    const out = makeTempDir('gt-baseline-rd-out-');

    const plain = scan(root);
    assert.equal(plain.status, 0, plain.out);
    const plainSummary = summaryOf(path.join(root, '.gatetest', 'reports'));
    assert.equal(plainSummary.checks.baselined, 1);
    assert.equal(plainSummary.checks.blockingErrors, 0);
    fs.rmSync(path.join(root, '.gatetest', 'reports'), { recursive: true, force: true });

    const moved = scan(root, ['--report-dir', out]);
    assert.equal(moved.status, plain.status, `--report-dir changed the verdict:\n${moved.out}`);
    assert.match(moved.out, /GATE: PASSED/);
    assert.match(moved.out, /1 pre-existing finding\(s\) baselined/);
    const movedSummary = summaryOf(out);
    assert.equal(movedSummary.checks.baselined, plainSummary.checks.baselined);
    assert.equal(movedSummary.checks.blockingErrors, plainSummary.checks.blockingErrors);

    // The pair: the generated side followed the flag, the committed side stayed.
    assert.ok(walk(out).includes(LATEST), 'reports landed in --report-dir');
    assert.deepEqual(walk(path.join(root, '.gatetest')), ['baseline.json'], 'nothing generated in the checkout, baseline untouched');
  });

  it('GATETEST_REPORT_DIR behaves exactly like the flag', () => {
    const root = projectWithCommittedBaseline();
    const out = makeTempDir('gt-baseline-rd-env-');
    const r = scan(root, [], { GATETEST_REPORT_DIR: out });
    assert.equal(r.status, 0, r.out);
    assert.equal(summaryOf(out).checks.baselined, 1);
  });

  it('control: a repo with no baseline is unchanged — blocks the same way with and without --report-dir', () => {
    const root = project();
    const out = makeTempDir('gt-baseline-rd-nob-');
    const plain = scan(root);
    const moved = scan(root, ['--report-dir', out]);
    assert.notEqual(plain.status, 0, 'the fixture finding must block, or this control proves nothing');
    assert.equal(moved.status, plain.status);
    assert.match(moved.out, /GATE: BLOCKED/);
    const s = summaryOf(out);
    assert.equal(s.checks.baselined, 0);
    assert.equal(s.checks.blockingErrors, 1);
    assert.ok(!fs.existsSync(path.join(root, '.gatetest', 'baseline.json')), 'a run never invents a baseline');
  });
});

describe('--baseline writes where the user commits it', () => {
  it('under --report-dir the file goes to <project>/.gatetest, not the report dir, and the next run reads it', () => {
    const root = project();
    const out = makeTempDir('gt-baseline-rd-write-');
    const cap = scan(root, ['--baseline', '--report-dir', out]);
    assert.equal(cap.status, 0, cap.out);
    assert.ok(fs.existsSync(path.join(root, '.gatetest', 'baseline.json')), 'baseline.json is in the project');
    assert.ok(!fs.existsSync(path.join(out, 'baseline.json')), 'and not in the report dir');
    assert.ok(walk(out).includes(LATEST), 'control: the report dir did receive the reports');

    const next = scan(root, ['--report-dir', out]);
    assert.equal(next.status, 0, next.out);
    assert.equal(summaryOf(out).checks.baselined, 1);
  });
});

describe('report-paths — the committed/generated split', () => {
  it('resolveCommittedRoot never moves; resolveMemoryRoot (the control) does', () => {
    const root = makeTempDir('gt-baseline-rd-unit-');
    const saved = process.env[paths.ENV_REPORT_DIR];
    try {
      delete process.env[paths.ENV_REPORT_DIR];
      assert.equal(paths.resolveCommittedRoot(root), path.join(root, '.gatetest'));
      assert.equal(paths.resolveMemoryRoot(root), path.join(root, '.gatetest'));
      process.env[paths.ENV_REPORT_DIR] = path.join(root, 'elsewhere');
      assert.equal(paths.resolveMemoryRoot(root), path.join(root, 'elsewhere'), 'control: the artifact root moves');
      assert.equal(paths.resolveCommittedRoot(root), path.join(root, '.gatetest'), 'the committed root does not');
      assert.equal(baseline.baselinePath(root), path.join(root, '.gatetest', 'baseline.json'));
    } finally {
      if (saved === undefined) delete process.env[paths.ENV_REPORT_DIR]; else process.env[paths.ENV_REPORT_DIR] = saved;
    }
  });

  it('capture and load share one path under GATETEST_REPORT_DIR', () => {
    const root = makeTempDir('gt-baseline-rd-roundtrip-');
    const saved = process.env[paths.ENV_REPORT_DIR];
    process.env[paths.ENV_REPORT_DIR] = path.join(root, 'elsewhere');
    try {
      const results = [{ module: 'security', checks: [{ name: 'sec:eval', passed: false, severity: 'error', file: 'src/a.js' }] }];
      const { path: written } = baseline.capture(results, root);
      assert.equal(written, path.join(root, '.gatetest', 'baseline.json'));
      assert.ok(baseline.load(root).has('security', 'sec:eval', 'src/a.js'));
      assert.ok(!fs.existsSync(path.join(root, 'elsewhere')), 'nothing written into the report dir');
    } finally {
      if (saved === undefined) delete process.env[paths.ENV_REPORT_DIR]; else process.env[paths.ENV_REPORT_DIR] = saved;
    }
  });

  it('accepted-risks.json is a committed input too (pinned: it already read from the project root)', () => {
    const root = makeTempDir('gt-baseline-rd-risks-');
    const saved = process.env[paths.ENV_REPORT_DIR];
    process.env[paths.ENV_REPORT_DIR] = path.join(root, 'elsewhere');
    try {
      saveAcceptedRisks(root, [{ id: 'f:1', reason: 'r', until: '2099-01-01' }]);
      assert.ok(fs.existsSync(path.join(root, '.gatetest', 'accepted-risks.json')));
      assert.equal(loadAcceptedRisks(root).length, 1);
    } finally {
      if (saved === undefined) delete process.env[paths.ENV_REPORT_DIR]; else process.env[paths.ENV_REPORT_DIR] = saved;
    }
  });
});

describe('seeds — committed memory still counts under --report-dir', () => {
  function withReportDir(dir, fn) {
    const saved = process.env[paths.ENV_REPORT_DIR];
    if (dir) process.env[paths.ENV_REPORT_DIR] = dir; else delete process.env[paths.ENV_REPORT_DIR];
    try { return fn(); } finally {
      if (saved === undefined) delete process.env[paths.ENV_REPORT_DIR]; else process.env[paths.ENV_REPORT_DIR] = saved;
    }
  }

  it('memory.json: a fresh report dir starts from the committed copy; its own copy wins once written', () => {
    const root = makeTempDir('gt-baseline-rd-seed-');
    const out = path.join(root, 'out');
    fs.mkdirSync(path.join(root, '.gatetest'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gatetest', 'memory.json'), JSON.stringify({ version: 2, scanCount: 7, modules: {} }));

    assert.equal(withReportDir(null, () => persistentMemory.load(root).scanCount), 7, 'control: default reads the committed file');
    assert.equal(withReportDir(out, () => persistentMemory.load(root).scanCount), 7, 'fresh --report-dir seeds from it');

    withReportDir(out, () => {
      const data = persistentMemory.load(root);
      data.scanCount = 8;
      persistentMemory.save(root, data);
      assert.equal(persistentMemory.load(root).scanCount, 8, 'its own copy wins');
    });
    assert.ok(fs.existsSync(path.join(out, 'memory.json')), 'the write followed --report-dir');
    assert.equal(JSON.parse(fs.readFileSync(path.join(root, '.gatetest', 'memory.json'), 'utf8')).scanCount, 7, 'the committed copy is untouched');
  });

  it('false-positives.json: the noise model and MemoryStore both see the committed dismissals', () => {
    const root = makeTempDir('gt-baseline-rd-fp-');
    const out = path.join(root, 'out');
    fs.mkdirSync(path.join(root, '.gatetest', 'memory'), { recursive: true });
    fs.writeFileSync(path.join(root, '.gatetest', 'memory', 'false-positives.json'), JSON.stringify({
      'security:a:src/a.js:1': { reason: 'x' }, 'security:b:src/b.js:2': { reason: 'x' }, 'security:c:src/c.js:3': { reason: 'x' },
    }));
    const dismissals = () => noiseModel.getNoiseReport(root).find((r) => r.module === 'security');
    assert.equal(withReportDir(null, () => dismissals().dismissals), 3, 'control');
    assert.equal(withReportDir(out, () => dismissals().dismissals), 3, 'under --report-dir');
    assert.equal(withReportDir(out, () => Object.keys(new MemoryStore(root).load().falsePositives).length), 3);
  });

  it('control: with no committed copy a fresh report dir is empty — a seed never invents state', () => {
    const root = makeTempDir('gt-baseline-rd-noseed-');
    withReportDir(path.join(root, 'out'), () => {
      assert.equal(persistentMemory.load(root).scanCount, 0);
      assert.deepEqual(new MemoryStore(root).load().falsePositives, {});
    });
  });
});
