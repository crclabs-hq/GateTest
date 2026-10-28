'use strict';

// GT-F.28 — a corpus / fleet runner reads only a report the scan just wrote.
//
// The defect: every runner spawned the CLI and then read
// `<project>/.gatetest/reports/gatetest-report-latest.json`. A repo that
// commits that file (or a reused checkout holding a previous run's) lent its
// numbers to a scan that crashed before its reporter ran. Proof: a planted
// stale report plus a crashed scan reads NOT CHECKED, never the stale
// numbers; a normal run reads its own fresh report.
//
// The scan here is a stub CLI written at runtime under the private TMPDIR:
// it honours `--report-dir` like the real one, and misbehaves on request.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const { runFreshScan } = require('../scripts/lib/fresh-scan-report');
const rw = require('../scripts/real-world-precision');
const det = require('../scripts/determinism-check');
const h2h = require('../scripts/head-to-head');

const STUB_SRC = `
const fs = require('fs');
const path = require('path');
const argv = process.argv.slice(2);
const dir = argv[argv.indexOf('--report-dir') + 1];
const mode = process.env.STUB_MODE;
const err = (n) => Array.from({ length: n }, (_, i) => ({ name: 'rule-' + i, passed: false, severity: 'error', confidence: 1, file: 'a.js', line: i + 1 }));
const report = { results: [{ module: 'm', checks: err(Number(process.env.STUB_FINDINGS || 0)) }],
  summary: { checks: { blockingErrors: Number(process.env.STUB_FINDINGS || 0), failed: Number(process.env.STUB_FINDINGS || 0) }, modules: { total: 1 } } };
if (mode === 'ok') {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'gatetest-report-latest.json'), JSON.stringify(report));
  console.log('  Errors:   ' + process.env.STUB_FINDINGS + ' blocking');
} else if (mode === 'crash-after-summary') {
  console.log('  Errors:   0 blocking');
  process.exit(1);
} else if (mode === 'crash-silent') {
  process.exit(1);
} else if (mode === 'kill') {
  process.kill(process.pid, 'SIGKILL');
}
`;

/** A scanned "repo" that committed a stale report claiming zero findings,
 *  and a stub CLI that behaves as `mode` says. */
function fixture(mode, findings = 3) {
  const root = makeTempDir('gt-f28-');
  const project = path.join(root, 'repo');
  const stale = path.join(project, '.gatetest', 'reports');
  fs.mkdirSync(stale, { recursive: true });
  const staleReport = { results: [{ module: 'm', checks: [] }], summary: { checks: { blockingErrors: 0, failed: 0 }, modules: { total: 1 } }, stale: true };
  fs.writeFileSync(path.join(stale, 'gatetest-report-latest.json'), JSON.stringify(staleReport));
  const cli = path.join(root, 'stub-cli.js');
  fs.writeFileSync(cli, STUB_SRC);
  const env = { ...process.env, STUB_MODE: mode, STUB_FINDINGS: String(findings) };
  // Swap the real CLI for the stub; every other argument passes through.
  const run = (argv, opts, o) => runFreshScan([cli, ...argv.slice(1)], { ...opts, env: { ...(opts.env || {}), ...env } }, o);
  return { project, run };
}

describe('runFreshScan — the helper', () => {
  it('control: a normal run returns the report it just wrote, not the committed one', () => {
    const { project, run } = fixture('ok', 3);
    const r = run(['cli', 'scan', '--project', project], {}, {});
    assert.equal(r.crash, null);
    assert.equal(r.noReport, null);
    assert.equal(r.report.stale, undefined);
    assert.equal(r.report.results[0].checks.length, 3);
  });
  it('a crash after the summary line, with a stale report in the repo → no report', () => {
    const { project, run } = fixture('crash-after-summary');
    const r = run(['cli', 'scan', '--project', project], {}, {});
    assert.equal(r.report, null);
    assert.equal(r.reportText, null);
    assert.match(r.noReport, /wrote no report/);
  });
  it('a killed scan is a crash', () => {
    const { project, run } = fixture('kill');
    const r = run(['cli', 'scan', '--project', project], {}, {});
    assert.match(r.crash, /killed by SIGKILL/);
    assert.equal(r.report, null);
  });
  it('the stale file in the repo is left untouched and the scan ran against a different report dir', () => {
    const { project, run } = fixture('ok', 1);
    run(['cli', 'scan', '--project', project], {}, {});
    const kept = JSON.parse(fs.readFileSync(path.join(project, '.gatetest', 'reports', 'gatetest-report-latest.json'), 'utf8'));
    assert.equal(kept.stale, true);
  });
});

describe('real-world-precision scan() — a crashed scan is NOT CHECKED, never the stale numbers', () => {
  const repo = { name: 'clean', maxBlocking: 0 };
  it('control: a normal run reads the fresh report (3 findings, over its ceiling of 0)', () => {
    const { project, run } = fixture('ok', 3);
    const s = rw.scan(project, run);
    assert.equal(s.blocking, 3);
    assert.equal(s.findings.length, 3);
    assert.equal(rw.judgeRepo(repo, s).ok, false);
  });
  it('planted stale report (0 findings) + a scan that crashed after its summary line → unjudged NOT CHECKED', () => {
    const { project, run } = fixture('crash-after-summary');
    const s = rw.scan(project, run);
    assert.equal(s.findings, null);
    const v = rw.judgeRepo(repo, s);
    assert.equal(v.unjudged, true);
    assert.equal(v.ok, false);
    assert.match(v.failure, /could not be measured — NOT CHECKED/);
  });
  it('the same crash on a recall-floor repo is unjudged too, not read as 0 findings', () => {
    const { project, run } = fixture('crash-after-summary');
    const v = rw.judgeRepo({ name: 'goat', minBlocking: 5 }, rw.scan(project, run));
    assert.equal(v.unjudged, true);
    assert.match(v.failure, /could not be measured/);
  });
  it('a scan killed outright throws NOT CHECKED (a failure to measure)', () => {
    const { project, run } = fixture('kill');
    assert.throws(() => rw.scan(project, run), /^Error: NOT CHECKED: the scan was killed by SIGKILL/);
  });
  it('a silent crash (no summary line, no report) throws NOT CHECKED', () => {
    const { project, run } = fixture('crash-silent');
    assert.throws(() => rw.scan(project, run), /^Error: NOT CHECKED: could not read a blocking count/);
  });
});

describe('determinism-check scan() — never compares a run to a leftover report', () => {
  const opts = (project) => ({ project, suite: 'quick', runs: 2 });
  it('control: a normal run returns the report it wrote', () => {
    const { project, run } = fixture('ok', 2);
    assert.equal(det.scan(opts(project), run).results[0].checks.length, 2);
  });
  it('a crashed run beside a stale report throws NOT CHECKED instead of returning the stale one', () => {
    const { project, run } = fixture('crash-after-summary');
    assert.throws(() => det.scan(opts(project), run), /^Error: NOT CHECKED: the scan wrote no report/);
  });
});

describe('head-to-head runGatetest() — a crashed scan does not report the stale count', () => {
  it('control: a normal run reads blocking from the fresh report', () => {
    const { project, run } = fixture('ok', 4);
    const r = h2h.runGatetest(project, 'quick', 60000, run);
    assert.equal(r.blocking, 4);
    assert.equal(r.total, 4);
  });
  it('a crash beside a stale report (blockingErrors: 0) is not ok and carries no count of 0', () => {
    const { project, run } = fixture('crash-silent');
    const r = h2h.runGatetest(project, 'quick', 60000, run);
    assert.notEqual(r.blocking, 0);
    assert.equal(r.blocking, undefined);
    assert.doesNotMatch(String(r.status), /^ok/i);
  });
});

describe('no runner reads a scan report out of the scanned project', () => {
  const ROOT = path.resolve(__dirname, '..');
  for (const f of ['real-world-precision.js', 'determinism-check.js', 'head-to-head.js']) {
    it(`${f} goes through scripts/lib/fresh-scan-report.js`, () => {
      const src = fs.readFileSync(path.join(ROOT, 'scripts', f), 'utf8');
      assert.match(src, /fresh-scan-report/);
      assert.doesNotMatch(src, /gatetest-report-latest\.json'\)/, 'a runner must not read <project>/.gatetest/reports/... itself');
    });
  }
});
