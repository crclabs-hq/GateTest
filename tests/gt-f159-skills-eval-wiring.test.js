'use strict';

/**
 * Control-pair and CLI E2E wiring tests for GT-F.159 (ADR-014 §4 rule 6):
 * `scripts/ops/skills-eval-check.js` -> `src/core/skills-eval-harness.js`
 * + honest initial `evals/RESULTS.json` ledger & `.claude/skills/README.md`.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');
const CLI = path.join(REPO, 'scripts', 'ops', 'skills-eval-check.js');

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 10000,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : -1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function plantFixture(root, { skills = ['alpha', 'beta'], readmeStates = {}, results = null, omitReadme = false } = {}) {
  const skillsDir = path.join(root, '.claude', 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  const rows = [
    '# Fixture skills',
    '',
    '| # | Skill | Fires on | Stage | Check state |',
    '|---|---|---|---|---|',
  ];
  skills.forEach((name, idx) => {
    const sDir = path.join(skillsDir, name);
    fs.mkdirSync(path.join(sDir, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(sDir, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture ${name}.\n---\nBody.\n`);
    fs.writeFileSync(path.join(sDir, 'evals', 'positive.md'), '# positive\n');
    fs.writeFileSync(path.join(sDir, 'evals', 'negative.md'), '# negative\n');
    const state = readmeStates[name] || 'not checked';
    rows.push(`| ${idx + 1} | \`${name}\` | trigger | GT-F.155 | ${state} |`);
  });
  const readmePath = path.join(skillsDir, 'README.md');
  if (!omitReadme) fs.writeFileSync(readmePath, `${rows.join('\n')}\n`);

  const resultsPath = path.join(root, 'evals', 'RESULTS.json');
  if (results !== null) {
    fs.mkdirSync(path.dirname(resultsPath), { recursive: true });
    fs.writeFileSync(resultsPath, typeof results === 'string' ? results : `${JSON.stringify(results, null, 2)}\n`);
  }
  return { skillsDir, readmePath, resultsPath };
}

describe('[GT-F.159] scripts/ops/skills-eval-check.js production wiring', () => {
  it('REAL REPO: non-strict truthfulness exits 0 with honest NOT CHECKED coverage; --strict fails closed (exit 1)', () => {
    const res = runCli(['--json']);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.evalCoverageStatus, 'NOT CHECKED');
    assert.equal(report.mode, 'truthfulness');
    assert.equal(report.summary.totalSkills, 12);
    assert.equal(report.summary.passed, 0);
    assert.equal(report.summary.blocked, 0);
    assert.equal(report.summary.notChecked, 12);
    assert.equal(report.summary.readmeUnverifiedClaims, 0);
    assert.deepEqual(report.findings, []);

    const strict = runCli(['--strict', '--json']);
    assert.equal(strict.status, 1, strict.stdout + strict.stderr);
    const strictReport = JSON.parse(strict.stdout);
    assert.equal(strictReport.status, 'BLOCKED');
    assert.equal(strictReport.evalCoverageStatus, 'NOT CHECKED');
    assert.equal(strictReport.mode, 'strict');
    assert.ok(strictReport.findings.some((f) => f.code === 'strict-unverified-skills'));
  });

  it('POSITIVE CONTROL: every skill with passing positive + negative verdicts and checked README exits 0 under --strict', () => {
    withTempDir('gt-f159-pass-', (root) => {
      const fx = plantFixture(root, {
        skills: ['alpha', 'beta'],
        readmeStates: { alpha: 'checked', beta: 'checked' },
        results: {
          date: '2026-12-06T23:55:00Z',
          model: 'eval-harness-fixture',
          commit: '90b82f9fd',
          runId: 'fixture-run-pass-1',
          skills: {
            alpha: { positive: 'PASSED', negative: 'PASSED' },
            beta: { positive: 'PASSED', negative: 'PASSED' },
          },
        },
      });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--readme', fx.readmePath, '--strict', '--json']);
      assert.equal(res.status, 0, res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.evalCoverageStatus, 'PASSED');
      assert.equal(report.summary.passed, 2);
      assert.equal(report.summary.notChecked, 0);
      assert.equal(report.summary.readmeVerifiedClaims, 2);
      assert.deepEqual(report.findings, []);
    });
  });

  it('NEGATIVE CONTROL: README claiming checked with not_checked, missing negative verdict, or BLOCKED verdict exits 1', () => {
    withTempDir('gt-f159-untruthful-', (root) => {
      const fx = plantFixture(root, {
        skills: ['alpha'],
        readmeStates: { alpha: 'checked' },
        results: {
          date: '2026-12-06',
          model: 'not-executed',
          commit: '90b82f9fd',
          skills: { alpha: { status: 'not_checked', positive: 'NOT CHECKED', negative: 'NOT CHECKED' } },
        },
      });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--readme', fx.readmePath, '--json']);
      assert.equal(res.status, 1, res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.equal(report.summary.readmeUnverifiedClaims, 1);
      assert.ok(report.findings.some((f) => f.code === 'unverified-readme-claim' && f.skill === 'alpha'));
    });

    withTempDir('gt-f159-missing-neg-', (root) => {
      const fx = plantFixture(root, {
        skills: ['alpha'],
        readmeStates: { alpha: 'checked' },
        results: {
          date: '2026-12-06',
          model: 'eval-harness-fixture',
          commit: '90b82f9fd',
          skills: { alpha: { positive: 'PASSED' } },
        },
      });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 1, res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.ok(report.findings.some((f) => f.code === 'incomplete-eval-pair' && f.skill === 'alpha'));
      assert.ok(report.findings.some((f) => f.code === 'unverified-readme-claim' && f.skill === 'alpha'));
    });

    withTempDir('gt-f159-failed-verdict-', (root) => {
      const fx = plantFixture(root, {
        skills: ['alpha'],
        readmeStates: { alpha: 'not checked' },
        results: {
          date: '2026-12-06',
          model: 'eval-harness-fixture',
          commit: '90b82f9fd',
          skills: { alpha: { positive: 'PASSED', negative: 'BLOCKED' } },
        },
      });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 1, res.stdout + res.stderr);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'BLOCKED');
      assert.ok(report.findings.some((f) => f.code === 'eval-failed' && f.skill === 'alpha'));
    });
  });

  it('NOT CHECKED CONTROLS: corrupt JSON, missing README, missing RESULTS, unreadable skillsDir, symlink, and FIFO DoS exit 2', () => {
    withTempDir('gt-f159-corrupt-', (root) => {
      const fx = plantFixture(root, { skills: ['alpha'], results: '{not-valid-json' });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 2);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'NOT CHECKED');
      assert.ok(report.findings.some((f) => f.code === 'invalid-results-json'));
    });

    withTempDir('gt-f159-noreadme-', (root) => {
      const fx = plantFixture(root, {
        skills: ['alpha'],
        omitReadme: true,
        results: { date: '2026-12-06', model: 'not-executed', commit: '90b82f9fd', skills: { alpha: { positive: 'NOT CHECKED', negative: 'NOT CHECKED' } } },
      });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 2);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'NOT CHECKED');
      assert.ok(report.findings.some((f) => f.code === 'not-found' && f.message.includes('README.md')));
    });

    withTempDir('gt-f159-noresults-', (root) => {
      const fx = plantFixture(root, { skills: ['alpha'], results: null });
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 2);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'NOT CHECKED');
      assert.ok(report.findings.some((f) => f.code === 'not-found' && f.message.includes('RESULTS.json')));
    });

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      withTempDir('gt-f159-eacces-', (root) => {
        const fx = plantFixture(root, {
          skills: ['alpha'],
          results: { date: '2026-12-06', model: 'not-executed', commit: '90b82f9fd', skills: { alpha: { positive: 'NOT CHECKED', negative: 'NOT CHECKED' } } },
        });
        fs.chmodSync(fx.skillsDir, 0o000);
        try {
          const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
          assert.equal(res.status, 2, res.stdout + res.stderr);
          const report = JSON.parse(res.stdout);
          assert.equal(report.status, 'NOT CHECKED');
          assert.ok(report.findings.some((f) => f.code === 'dir-unreadable'));
        } finally {
          fs.chmodSync(fx.skillsDir, 0o700);
        }
      });
    }

    withTempDir('gt-f159-symlink-', (root) => {
      const fx = plantFixture(root, { skills: ['alpha'], results: null });
      const realFile = path.join(root, 'real-results.json');
      fs.writeFileSync(realFile, JSON.stringify({ date: '2026-12-06', model: 'not-executed', commit: '90b82f9fd', skills: { alpha: { positive: 'PASSED', negative: 'PASSED' } } }));
      fs.mkdirSync(path.dirname(fx.resultsPath), { recursive: true });
      fs.symlinkSync(realFile, fx.resultsPath);
      const res = runCli(['--skills-dir', fx.skillsDir, '--results', fx.resultsPath, '--json']);
      assert.equal(res.status, 2);
      const report = JSON.parse(res.stdout);
      assert.equal(report.status, 'NOT CHECKED');
      assert.ok(report.findings.some((f) => f.code === 'symlink-refused'));
    });

    withTempDir('gt-f159-fifo-', (root) => {
      const fx = plantFixture(root, { skills: ['alpha'], results: null });
      const fifoPath = path.join(root, 'results-fifo.json');
      execFileSync('mkfifo', [fifoPath]);
      try {
        const res = runCli(['--skills-dir', fx.skillsDir, '--results', fifoPath, '--json']);
        assert.equal(res.status, 2);
        const report = JSON.parse(res.stdout);
        assert.equal(report.status, 'NOT CHECKED');
        assert.ok(report.findings.some((f) => f.code === 'not-regular-file'));
      } finally {
        fs.rmSync(fifoPath, { force: true });
      }
    });
  });

  it('CLI ARGUMENT HARDENING: --help exits 0; --help=1, --json=false, --strict=false, and unknown flags exit 2', () => {
    const help = runCli(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage: node scripts\/ops\/skills-eval-check\.js/);

    for (const badArgs of [['--help=1'], ['--json=false'], ['--strict=false'], ['-h=yes'], ['--unknown'], ['--results']]) {
      const res = runCli(badArgs);
      assert.equal(res.status, 2, `expected exit 2 for ${badArgs.join(' ')}, got ${res.status}`);
      assert.equal(res.stdout, '');
      assert.match(res.stderr, /NOT CHECKED/);
    }
  });
});
