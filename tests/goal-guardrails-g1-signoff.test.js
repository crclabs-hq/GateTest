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

const runEnforcer = (dir) => spawnSync(process.execPath, [ENFORCER, '--mode=local', '--base=main', `--cwd=${dir}`], { encoding: 'utf8' });

const TRAILER = (files, quote = 'yes, billing PRs may pass') => `Zero-Touch-Authorized: Craig 2026-11-29 "${quote}" files=${files}`;

function scenario(files, message, check) {
  withRepo((d) => {
    for (const [rel, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, rel)), { recursive: true });
      fs.writeFileSync(path.join(d, rel), content);
    }
    git(d, ['add', '.']);
    git(d, ['commit', '-q', '-m', message]);
  }, (d) => {
    writeProof(d, git(d, ['rev-parse', 'HEAD']));
    const res = runEnforcer(d);
    check(res, res.stdout + res.stderr);
  });
}

const BILLING = 'website/app/lib/billing-helper.js';
const blocked = (res, out) => { assert.notEqual(res.status, 0, out); assert.match(out, /\[BLOCKED\] G1:ZERO-TOUCH/); };

describe('G1:ZERO-TOUCH owner sign-off trailer and rename dodge', () => {
  it('blocks a zero-touch file with no trailer', () => {
    scenario({ [BILLING]: 'x\n' }, 'edit billing', blocked);
  });

  it('passes (owner-authorized) with a valid trailer and prints file, date and quote', () => {
    scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${TRAILER(BILLING)}`, (res, out) => {
      assert.equal(res.status, 0, out);
      assert.match(out, /PASSED \(owner-authorized\)\] G1:ZERO-TOUCH/);
      assert.match(out, /Craig 2026-11-29\) website\/app\/lib\/billing-helper\.js: "yes, billing PRs may pass"/);
    });
  });

  it('blocks when the trailer lists a different file', () => {
    scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${TRAILER('website/app/lib/other-billing.js')}`, blocked);
  });

  it('blocks every malformed trailer', () => {
    const bad = [
      `Zero-Touch-Authorized: Craig 2026-11-29 files=${BILLING}`,
      `Zero-Touch-Authorized: Craig "words" files=${BILLING}`,
      `Zero-Touch-Authorized: Craig 2026-11-29 "" files=${BILLING}`,
      'Zero-Touch-Authorized: Craig 2026-11-29 "words" files=',
      'Zero-Touch-Authorized: Craig 2026-11-29 "words" files=website/app/lib/*.js',
      'Zero-Touch-Authorized: Craig 2026-11-29 "words" files=website/app/lib/',
      'Zero-Touch-Authorized: Craig 2026-13-45 "words" files=x.js',
    ];
    for (const t of bad) scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${t}`, (res, out) => { blocked(res, out); assert.match(out, /Malformed/, t); });
  });

  it('a trailer can never authorise the guardrail file itself', () => {
    const g = 'scripts/enforce-goal-guardrails.mjs';
    scenario({ [BILLING]: 'x\n', [g]: '// edit\n' }, `edit\n\n${TRAILER(`${BILLING},${g}`)}`, (res, out) => {
      blocked(res, out);
      assert.match(out, /cannot authorise governance file/);
    });
  });

  it('blocks a renamed Stripe-calling file, and passes it only when a trailer lists it', () => {
    const f = 'website/app/lib/webhook-subscription-events.js';
    for (const code of ['await stripe.subscriptions.retrieve(id);\n', "fetch('https://api.stripe.com/v1/x');\n", "post('/v1/checkout/sessions');\n", 'const k = process.env.STRIPE_SECRET_KEY;\n']) {
      scenario({ 'src/core/pay-sync.js': code }, 'add', (res, out) => { blocked(res, out); assert.match(out, /calls the Stripe API/); });
    }
    scenario({ [f]: 'await stripe.subscriptions.retrieve(id);\n' }, 'add', blocked);
    scenario({ [f]: 'await stripe.subscriptions.retrieve(id);\n' }, `add\n\n${TRAILER(f)}`, (res, out) => {
      assert.equal(res.status, 0, out);
      assert.match(out, /PASSED \(owner-authorized\)/);
    });
  });

  it('does not block a comment-only mention of stripe', () => {
    scenario({ 'src/core/notes-helper.js': "'use strict';\n// stripe.subscriptions.retrieve is handled by the billing team; see api.stripe.com docs\n/* checkout/sessions */\nmodule.exports = 1;\n" }, 'add', (res, out) => {
      assert.equal(res.status, 0, out);
      assert.doesNotMatch(out, /BLOCKED\] G1/);
    });
  });
});
