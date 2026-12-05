'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ENFORCER = path.resolve(__dirname, '..', 'scripts', 'enforce-goal-guardrails.mjs');

const git = (cwd, args) => execFileSync(
  'git',
  ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
  { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
).trim();

function withRepo(setupFn, testFn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-goal-guardrails-'));
  try {
    git(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Fixture\n');
    fs.writeFileSync(path.join(dir, 'CODEOWNERS'), '* @ccantynz\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'chore: base']);
    git(dir, ['checkout', '-q', '-b', 'feat/probe']);
    setupFn(dir);
    testFn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeProof(dir, commitSha) {
  const artDir = path.join(dir, 'artifacts');
  fs.mkdirSync(artDir, { recursive: true });
  const sourceNames = [
    'wave1-3-external-proof.json',
    'precision-proof.json',
    'sovereign-calibration-proof.json',
    'unseen-repo-pilot-proof.json',
    'cve-harvest-scorecard.json',
  ];
  const sourceArtifacts = sourceNames.map((name) => {
    const full = path.join(artDir, name);
    const body = JSON.stringify({ fixture: name }) + '\n';
    fs.writeFileSync(full, body);
    return { path: `artifacts/${name}`, sha256: crypto.createHash('sha256').update(body).digest('hex') };
  });
  const proofPath = path.join(artDir, 'goal-proof.json');
  fs.writeFileSync(proofPath, JSON.stringify({
    schemaVersion: '2.0.0',
    commitSha,
    generatedAt: new Date().toISOString(),
    sourceArtifacts,
    externalOracles: [{ tool: 'adversarial-probe:crypto', command: 'node scripts/adversarial-probes.mjs --probe=crypto', exitCode: 0, durationMs: 12, metrics: { dsseVerified: true } }],
    precisionBenchmark: { blockingTotal: 10, truePositives: 10, falsePositives: 0, acceptable: 0, falsePositiveRate: 0, deafScannerDetected: false },
    cveRecall: {
      total: 20, trueCatch: 11, blindSpot: 9, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.55,
      train: { total: 15, trueCatch: 9, blindSpot: 6, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.6 },
      holdout: { total: 5, trueCatch: 2, blindSpot: 3, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.4 },
      ecosystems: {
        wordpress: { total: 10, trueCatch: 6, blindSpot: 4, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.6 },
        npm: { total: 10, trueCatch: 5, blindSpot: 5, staleFp: 0, regressionNoise: 0, skipped: 0, recall: 0.5 },
      },
      crashes: 0, p95Ms: 1.5,
    },
    phase2Gates: { gapA_cveRecall: true, gapB_nonVacuousBlocking: true, gapC_canonicalGoalProof: true, waveAPacksVerified: false, allPassed: true },
    allPassed: true,
  }, null, 2) + '\n');
}

const runEnforcer = (dir, extra = []) => spawnSync(process.execPath, [ENFORCER, '--mode=local', '--base=main', `--cwd=${dir}`, ...extra], { encoding: 'utf8' });

describe('scripts/enforce-goal-guardrails.mjs — control pairs', () => {
  it('blocks G1:ZERO-TOUCH on billing, legal, and website CSS edits', () => {
    for (const rel of ['src/stripe-webhook.js', 'website/app/legal/terms.ts', 'website/app/x.css']) {
      withRepo((d) => {
        const full = path.join(d, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, '/* modified */\n');
        git(d, ['add', '.']);
        git(d, ['commit', '-q', '-m', `edit ${rel}`]);
      }, (d) => {
        writeProof(d, git(d, ['rev-parse', 'HEAD']));
        const res = runEnforcer(d);
        assert.notEqual(res.status, 0, `${rel} must be blocked`);
        assert.match(res.stdout + res.stderr, /\[BLOCKED\] G1:ZERO-TOUCH/, rel);
      });
    }
  });

  it('blocks G2:SELF-SUFFICIENT when adding @sentry/node to package.json', () => {
    withRepo((d) => {
      fs.writeFileSync(path.join(d, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: { '@sentry/node': '^8.0.0' } }, null, 2) + '\n');
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'add sentry']);
    }, (d) => {
      writeProof(d, git(d, ['rev-parse', 'HEAD']));
      const res = runEnforcer(d);
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G2:SELF-SUFFICIENT/);
    });
  });

  it('blocks G4:IMMUTABLE when introducing it.skip( in a test file', () => {
    withRepo((d) => {
      fs.mkdirSync(path.join(d, 'tests'), { recursive: true });
      fs.writeFileSync(path.join(d, 'tests/sample.test.js'), "const { it } = require('node:test');\nit.skip('disabled', () => {});\n");
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'skip test']);
    }, (d) => {
      writeProof(d, git(d, ['rev-parse', 'HEAD']));
      const res = runEnforcer(d);
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G4:IMMUTABLE/);
    });
  });

  it('blocks G8:FAIL-CLOSED when workflow YAML sets continue-on-error: true', () => {
    withRepo((d) => {
      fs.mkdirSync(path.join(d, '.github/workflows'), { recursive: true });
      fs.writeFileSync(path.join(d, '.github/workflows/ci.yml'), 'jobs:\n  test:\n    continue-on-error: true\n');
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'fail open']);
    }, (d) => {
      writeProof(d, git(d, ['rev-parse', 'HEAD']));
      const res = runEnforcer(d);
      assert.notEqual(res.status, 0);
      assert.match(res.stdout + res.stderr, /\[BLOCKED\] G8:FAIL-CLOSED/);
    });
  });

  it('blocks G13:PROOF-ARTIFACT when proof JSON is missing or has mismatched commitSha', () => {
    withRepo((d) => {
      fs.writeFileSync(path.join(d, 'README.md'), '# Fixture updated\n');
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'docs update']);
    }, (d) => {
      const missing = runEnforcer(d);
      assert.notEqual(missing.status, 0);
      assert.match(missing.stdout + missing.stderr, /\[BLOCKED\] G13:PROOF-ARTIFACT/);
      writeProof(d, '0'.repeat(40));
      const mismatch = runEnforcer(d);
      assert.notEqual(mismatch.status, 0);
      assert.match(mismatch.stdout + mismatch.stderr, /\[BLOCKED\] G13:PROOF-ARTIFACT/);
    });
  });

  it('passes a clean diff with a valid commit-bound goal-proof.json', () => {
    withRepo((d) => {
      fs.mkdirSync(path.join(d, 'src/core'), { recursive: true });
      fs.writeFileSync(path.join(d, 'src/core/clean-helper.js'), "'use strict';\nmodule.exports = (x) => Number(x) + 1;\n");
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'feat: add clean helper']);
    }, (d) => {
      writeProof(d, git(d, ['rev-parse', 'HEAD']));
      const res = runEnforcer(d);
      assert.equal(res.status, 0, `expected exit 0, got ${res.status}:\n${res.stdout}\n${res.stderr}`);
      assert.match(res.stdout, /Goal guardrails PASSED/);
    });
  });
});
