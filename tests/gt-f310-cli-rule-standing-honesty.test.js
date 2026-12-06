'use strict';

// =============================================================================
// GT-F.310 (KI 253): Plain CLI rule-standing honesty.
//
// When rule standing is NOT enforced (plain CLI default), GateTest must NEVER
// stay silent about it: `summary.standing` records `enforced: false`,
// `enforcedReason: 'not-enforced-plain-cli'`, and `unprovenBlocking`, and both
// `console-reporter` and `compact-reporter` explicitly print that rule standing
// was NOT enforced (and how many blocking findings came from unproven rules).
//
// Control pairs verify that `--enforce-standing` / `enforceStanding: true`
// suppresses the "NOT enforced" notice and prints enforced standing lines.
// =============================================================================

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'bin', 'gatetest.js');
const ruleStanding = require(path.join(ROOT, 'src', 'core', 'rule-standing.js'));
const { buildStandingSummary, formatStandingLines } = require(path.join(ROOT, 'src', 'core', 'standing-summary-line.js'));
const { GateTestRunner } = require(path.join(ROOT, 'src', 'core', 'runner.js'));
const { GateTestConfig } = require(path.join(ROOT, 'src', 'core', 'config.js'));
const { ConsoleReporter } = require(path.join(ROOT, 'src', 'reporters', 'console-reporter.js'));
const { formatCompact } = require(path.join(ROOT, 'src', 'reporters', 'compact-reporter.js'));

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\x1b\[[0-9;]*m/g;

function captureConsole(fn) {
  const lines = [];
  const orig = console.log;
  console.log = (...args) => lines.push(args.join(' '));
  return Promise.resolve().then(fn).finally(() => { console.log = orig; }).then(() => lines.join('\n').replace(ANSI_RE, ''));
}

function ledgerWith(rules) {
  const f = path.join(makeTempDir('gt-f310-ledger-'), 'ledger.json');
  fs.writeFileSync(f, JSON.stringify({ schemaVersion: 1, counts: {}, rules }));
  return f;
}

function runCli(args) {
  const env = { ...process.env, NO_COLOR: '1' };
  delete env.GATETEST_ENFORCE_STANDING;
  try {
    const stdout = execFileSync(process.execPath, [BIN, ...args], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    return { exitCode: 0, stdout };
  } catch (err) {
    return {
      exitCode: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function resolveHoldoutCheckout(name) {
  const base = path.join(os.homedir(), '.cache', 'gatetest-answer-keys', 'holdout', name);
  if (!fs.existsSync(base)) return null;
  const dirs = fs.readdirSync(base, { withFileTypes: true })
    .filter((e) => e.isDirectory() && e.name !== '.gatetest')
    .map((e) => path.join(base, e.name));
  return dirs[0] || base;
}

afterEach(() => ruleStanding._resetCache());

describe('GT-F.310 unit: buildStandingSummary and formatStandingLines (single definition)', () => {
  it('counts only live, unfolded, blocking errors from non-proven rules', () => {
    const results = [{
      module: 'lint',
      checks: [
        { name: 'lint:unproven-1', passed: false, severity: 'error', confidence: 1.0, standing: { state: 'unproven' } },
        { name: 'lint:warning-standing', passed: false, severity: 'error', confidence: 0.9, standing: { state: 'warning' } },
        // Controls that MUST NOT be counted in unprovenBlocking:
        { name: 'lint:proven-rule', passed: false, severity: 'error', confidence: 1.0, standing: { state: 'proven' } },
        { name: 'lint:suppressed', passed: false, severity: 'error', confidence: 1.0, suppressed: true, standing: { state: 'unproven' } },
        { name: 'lint:low-conf', passed: false, severity: 'error', confidence: 0.3, standing: { state: 'unproven' } },
        { name: 'lint:warn-sev', passed: false, severity: 'warning', confidence: 1.0, standing: { state: 'unproven' } },
        { name: 'lint:folded-dup', passed: false, severity: 'error', confidence: 1.0, foldedInto: 'other', standing: { state: 'unproven' } },
        { name: 'lint:passed', passed: true, severity: 'error', confidence: 1.0, standing: { state: 'unproven' } },
        { name: 'lint:explicit-nonblocking', passed: false, severity: 'error', blocking: false, confidence: 1.0, standing: { state: 'unproven' } },
      ],
    }];

    const summary = buildStandingSummary(results, { enforced: false });
    assert.equal(summary.enforced, false);
    assert.equal(summary.enforcedReason, 'not-enforced-plain-cli');
    assert.equal(summary.graceUntil, undefined);
    assert.equal(summary.blockingUnderGrace, undefined);
    assert.equal(summary.unprovenBlocking, 2);

    const lines = formatStandingLines(summary);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].tone, 'yellow');
    assert.equal(
      lines[0].text,
      'Rule standing: NOT enforced (opted out) — 2 blocking finding(s) from unproven rules; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision',
    );
  });

  it('control pair: liveCredential findings are excluded from unprovenBlocking while regular unproven findings are counted', () => {
    const withLiveCred = buildStandingSummary([{
      module: 'secrets',
      checks: [
        { name: 'secrets:aws-key', passed: false, severity: 'error', confidence: 1.0, liveCredential: true, standing: { state: 'warning' } },
      ],
    }], { enforced: false });
    assert.equal(withLiveCred.unprovenBlocking, 0);

    const withoutLiveCred = buildStandingSummary([{
      module: 'secrets',
      checks: [
        { name: 'secrets:aws-key', passed: false, severity: 'error', confidence: 1.0, standing: { state: 'warning' } },
      ],
    }], { enforced: false });
    assert.equal(withoutLiveCred.unprovenBlocking, 1);
  });

  it('control: unenforced summary with zero unproven blockers emits dim honest notice', () => {
    const summary = buildStandingSummary([], { enforced: false });
    assert.equal(summary.unprovenBlocking, 0);
    const lines = formatStandingLines(summary);
    assert.equal(lines.length, 1);
    assert.equal(lines[0].tone, 'dim');
    assert.equal(
      lines[0].text,
      'Rule standing: NOT enforced (opted out; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision)',
    );
  });

  it('control: enforced summary preserves ADR-021 Stage 1 notices with post-grace copy and never says NOT enforced', () => {
    const summary = {
      enforced: true,
      enforcedReason: 'enforced',
      notBlockingWarning: 1,
      notChecked: 3,
      unprovenBlocking: 0,
    };
    const lines = formatStandingLines(summary);
    assert.equal(lines.length, 2);
    assert.equal(lines[0].tone, 'dim');
    assert.equal(
      lines[0].text,
      '1 finding(s) from unproven rules reported as warnings, not blocking (unproven — advisory until measured)',
    );
    assert.equal(lines[1].tone, 'dim');
    assert.equal(
      lines[1].text,
      '3 finding(s) from rules below the precision bar: not checked, not blocking',
    );
    assert.ok(lines.every((l) => !/NOT enforced/.test(l.text)));
    assert.ok(lines.every((l) => !/under grace/.test(l.text)));
    assert.deepEqual(formatStandingLines({ enforced: true, notBlockingWarning: 0, notChecked: 0 }), []);
    assert.deepEqual(formatStandingLines(null), []);
    assert.deepEqual(formatStandingLines(undefined), []);
  });
});

describe('GT-F.310 integration: runner + ConsoleReporter + compact-reporter control pair', () => {
  const provenRule = { ruleId: 'lint:proven-rule', tp: 100, fp: 0, controlPairs: 1 };
  const poorRule = { ruleId: 'lint:poor-rule', tp: 10, fp: 30, controlPairs: 1 };

  async function runSynthetic({ enforceStanding }) {
    const dir = makeTempDir('gt-f310-proj-');
    fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
    ruleStanding._useLedger(ledgerWith([provenRule, poorRule]));

    const cfg = new GateTestConfig(dir);
    const runner = new GateTestRunner(cfg, {
      ...(enforceStanding === undefined ? {} : { enforceStanding }),
      now: new Date('2027-02-01T00:00:00Z'),
    });
    runner.register('lint', {
      async run(result) {
        result.addCheck('lint:proven-rule', false, { severity: 'error', file: 'index.js', line: 1, message: 'proven defect', confidence: 1 });
        result.addCheck('lint:poor-rule', false, { severity: 'error', file: 'index.js', line: 1, message: 'unproven defect', confidence: 1 });
      },
    });
    new ConsoleReporter(runner);

    let summary;
    const consoleOut = await captureConsole(async () => {
      summary = await runner.run(['lint']);
    });
    const compactOut = formatCompact(summary);
    return { summary, consoleOut, compactOut };
  }

  it('plain CLI (default) reports unprovenBlocking and prints NOT enforced in BOTH console and compact reporters', async () => {
    const { summary, consoleOut, compactOut } = await runSynthetic({});
    assert.equal(summary.standing.enforced, false);
    assert.equal(summary.standing.enforcedReason, 'not-enforced-plain-cli');
    assert.equal(summary.standing.unprovenBlocking, 1);
    const expected = /Rule standing: NOT enforced \(opted out\) — 1 blocking finding\(s\) from unproven rules; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision/;
    assert.match(consoleOut, expected);
    assert.match(compactOut, expected);
  });

  it('control: enforceStanding=true enforces standing, omits NOT enforced, and prints enforced standing notice', async () => {
    const { summary, consoleOut, compactOut } = await runSynthetic({ enforceStanding: true });
    assert.equal(summary.standing.enforced, true);
    assert.equal(summary.standing.enforcedReason, 'enforced');
    assert.equal(summary.standing.notChecked, 1);
    assert.equal(summary.standing.unprovenBlocking, 0);
    assert.doesNotMatch(consoleOut, /Rule standing: NOT enforced/);
    assert.doesNotMatch(compactOut, /Rule standing: NOT enforced/);
    assert.match(consoleOut, /1 finding\(s\) from rules below the precision bar: not checked, not blocking/);
    assert.match(compactOut, /1 finding\(s\) from rules below the precision bar: not checked, not blocking/);
  });
});

describe('GT-F.310 CLI end-to-end control pair (bin/gatetest.js)', () => {
  it('plain CLI (Stage 2 default enforced) vs --no-enforce-standing on a repo with an unproven finding', () => {
    const dir = makeTempDir('gt-f310-cli-');
    const reportDir = makeTempDir('gt-f310-rep-');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'api.js'), "export const API = 'http://localhost:3000/api';\n");

    const plainConsole = runCli(['--project', dir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--no-enforce-standing']);
    assert.match(
      plainConsole.stdout,
      /Rule standing: NOT enforced \(opted out\) — \d+ blocking finding\(s\) from unproven rules; drop --no-enforce-standing and unset GATETEST_ENFORCE_STANDING=0 to gate by measured precision/,
    );

    const plainJson = runCli(['--project', dir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--no-enforce-standing', '--json']);
    const plainEnvelope = JSON.parse(plainJson.stdout);
    const plainReport = JSON.parse(fs.readFileSync(plainEnvelope.report, 'utf8'));
    assert.equal(plainReport.summary.standing.enforced, false);
    assert.equal(plainReport.summary.standing.enforcedReason, 'not-enforced-plain-cli');
    assert.ok(plainReport.summary.standing.unprovenBlocking >= 1);
    assert.equal(plainReport.provenance.ruleStanding.enforcement, 'shadow');

    const enforcedConsole = runCli(['--project', dir, '--report-dir', reportDir, '--module', 'hardcodedUrl']);
    assert.doesNotMatch(enforcedConsole.stdout, /Rule standing: NOT enforced/);

    const enforcedJson = runCli(['--project', dir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--json']);
    const enforcedEnvelope = JSON.parse(enforcedJson.stdout);
    const enforcedReport = JSON.parse(fs.readFileSync(enforcedEnvelope.report, 'utf8'));
    assert.equal(enforcedReport.summary.standing.enforced, true);
    assert.equal(enforcedReport.summary.standing.enforcedReason, 'enforced');
    assert.equal(enforcedReport.provenance.ruleStanding.enforcement, 'enforced');
  });
});

describe('GT-F.310 real third-party OSS holdout repo controls (chalk & lodash)', () => {
  for (const repoName of ['chalk_chalk', 'lodash_lodash']) {
    const repoDir = resolveHoldoutCheckout(repoName);
    it(
      `${repoName}: --no-enforce-standing prints "Rule standing: NOT enforced" while plain CLI enforces by default`,
      { skip: !repoDir && `holdout cache missing for ${repoName}` },
      () => {
        const reportDir = makeTempDir(`gt-f310-${repoName}-`);

        const plainConsole = runCli(['--project', repoDir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--no-enforce-standing']);
        assert.equal(plainConsole.exitCode, 0, plainConsole.stderr || plainConsole.stdout);
        assert.match(plainConsole.stdout, /Rule standing: NOT enforced \(opted out/);

        const plainJson = runCli(['--project', repoDir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--no-enforce-standing', '--json']);
        assert.equal(plainJson.exitCode, 0, plainJson.stderr || plainJson.stdout);
        const plainReport = JSON.parse(fs.readFileSync(JSON.parse(plainJson.stdout).report, 'utf8'));
        assert.equal(plainReport.summary.standing.enforced, false);
        assert.equal(plainReport.summary.standing.enforcedReason, 'not-enforced-plain-cli');
        assert.equal(plainReport.provenance.ruleStanding.enforcement, 'shadow');

        const enforcedConsole = runCli(['--project', repoDir, '--report-dir', reportDir, '--module', 'hardcodedUrl']);
        assert.equal(enforcedConsole.exitCode, 0, enforcedConsole.stderr || enforcedConsole.stdout);
        assert.doesNotMatch(enforcedConsole.stdout, /Rule standing: NOT enforced/);

        const enforcedJson = runCli(['--project', repoDir, '--report-dir', reportDir, '--module', 'hardcodedUrl', '--json']);
        assert.equal(enforcedJson.exitCode, 0, enforcedJson.stderr || enforcedJson.stdout);
        const enforcedReport = JSON.parse(fs.readFileSync(JSON.parse(enforcedJson.stdout).report, 'utf8'));
        assert.equal(enforcedReport.summary.standing.enforced, true);
        assert.equal(enforcedReport.summary.standing.enforcedReason, 'enforced');
        assert.equal(enforcedReport.provenance.ruleStanding.enforcement, 'enforced');
      },
    );
  }
});
