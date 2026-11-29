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

const TODAY = new Date().toISOString().slice(0, 10);
const TRAILER = (files, quote = 'yes, billing PRs may pass', date = TODAY) => `Zero-Touch-Authorized: Craig ${date} "${quote}" files=${files}`;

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
      assert.match(out, /Craig \d{4}-\d{2}-\d{2}\) website\/app\/lib\/billing-helper\.js: "yes, billing PRs may pass"/);
    });
  });

  it('honours a trailer followed by a separate Co-Authored-By paragraph', () => {
    const msg = `edit billing\n\nbody paragraph\n\n${TRAILER(BILLING)}\n\nCo-Authored-By: Someone <a@example.invalid>`;
    scenario({ [BILLING]: 'x\n' }, msg, (res, out) => {
      assert.equal(res.status, 0, out);
      assert.match(out, /PASSED \(owner-authorized\)\] G1:ZERO-TOUCH/);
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
      scenario({ 'src/core/pay-sync.js': code }, 'add', (res, out) => { blocked(res, out); assert.match(out, /call the Stripe API/); });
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

  it('ignores a trailer line in mid-prose: it does not grant', () => {
    scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${TRAILER(BILLING)}\n\nMore prose after the trailer line.`, (res, out) => {
      blocked(res, out);
      assert.match(out, /a Zero-Touch-Authorized line in [0-9a-f]{9} was ignored: it must sit in the trailing trailer block/);
    });
  });

  it('blocks a future date and a one-word quote', () => {
    const future = new Date(Date.now() + 5 * 86400000).toISOString().slice(0, 10);
    scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${TRAILER(BILLING, 'yes, billing PRs may pass', future)}`, (res, out) => { blocked(res, out); assert.match(out, /after the commit date/); });
    scenario({ [BILLING]: 'x\n' }, `edit billing\n\n${TRAILER(BILLING, 'yes')}`, (res, out) => { blocked(res, out); assert.match(out, /at least 3 words/); });
  });

  it('blocks new Stripe-calling files under lib/, scripts/, bin/ and packages/', () => {
    for (const rel of ['lib/pay-sync.js', 'scripts/pay-sync.js', 'bin/pay-sync.js', 'packages/x/pay-sync.js']) {
      scenario({ [rel]: 'await stripe.subscriptions.retrieve(id);\n' }, 'add', blocked);
    }
  });

  it('blocks Stripe lines added to an existing modified file, and stays quiet when the edit adds none', () => {
    const rel = 'src/core/existing-helper.js';
    const run = (added, check) => withRepo((d) => {
      fs.mkdirSync(path.join(d, 'src/core'), { recursive: true });
      fs.writeFileSync(path.join(d, rel), "'use strict';\nmodule.exports = 1;\n");
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'base file']);
      git(d, ['branch', '-f', 'main', 'HEAD']);
      fs.appendFileSync(path.join(d, rel), added);
      git(d, ['add', '.']);
      git(d, ['commit', '-q', '-m', 'edit']);
    }, (d) => {
      writeProof(d, git(d, ['rev-parse', 'HEAD']));
      const res = runEnforcer(d);
      check(res, res.stdout + res.stderr);
    });
    run('const s = await stripe.charges.create({});\n', blocked);
    run('const n = 2;\n', (res, out) => { assert.equal(res.status, 0, out); });
  });

  it('blocks require and import forms of the stripe package', () => {
    scenario({ 'src/core/a.js': "const s = require('stripe')(k);\n" }, 'add', blocked);
    scenario({ 'src/core/b.js': "import Stripe from 'stripe';\n" }, 'add', blocked);
    scenario({ 'src/core/c.js': 'const m = await import("stripe");\n' }, 'add', blocked);
    scenario({ 'src/core/d.js': 'const k = Stripe.webhooks.constructEvent(b, h, s);\n' }, 'add', blocked);
  });

  it('G11 judges a binary by size, not by newline "lines"', () => {
    const noisy = Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from('\n'.repeat(600))]);
    scenario({ 'website/public/shot-1440.webp': noisy, 'src/core/small-helper.js': 'module.exports = 1;\n' }, 'add shot', (res, out) => {
      assert.equal(res.status, 0, out);
      assert.match(out, /\[PASS\] G11:PR-SIZE/);
    });
    scenario({ 'src/core/long-helper.js': 'const a = 1;\n'.repeat(600) }, 'add long', (res, out) => {
      assert.notEqual(res.status, 0, out);
      assert.match(out, /\[BLOCKED\] G11:PR-SIZE[\s\S]*long-helper\.js exceeds 500 lines/);
    });
    scenario({ 'website/public/big.png': Buffer.alloc(2 * 1024 * 1024, 1).fill(0, 0, 16) }, 'add big', (res, out) => {
      assert.notEqual(res.status, 0, out);
      assert.match(out, /\[BLOCKED\] G11:PR-SIZE[\s\S]*big\.png: binary file is 2048\.0 KB \(limit 1536\.0 KB\)/);
    });
  });

  it('G11 does not let a NUL byte hide a source file from the line limit', () => {
    const nulLong = Buffer.concat([Buffer.from([0]), Buffer.from('const a = 1;\n'.repeat(600))]);
    scenario({ 'src/core/evil.js': nulLong }, 'add evil', (res, out) => {
      assert.notEqual(res.status, 0, out);
      assert.match(out, /\[BLOCKED\] G11:PR-SIZE[\s\S]*evil\.js: NUL byte in a text\/source file/);
    });
    scenario({ 'src/core/short.ts': Buffer.concat([Buffer.from('let a = 1;\n'), Buffer.from([0]), Buffer.from('let b = 2;\n')]) }, 'add short', (res, out) => {
      assert.notEqual(res.status, 0, out);
      assert.match(out, /short\.ts: NUL byte/);
    });
    const webp = Buffer.concat([Buffer.from([0, 0, 0]), Buffer.from('\n'.repeat(600)), Buffer.from([0, 0])]);
    scenario({ 'website/public/a.webp': webp }, 'add webp', (res, out) => {
      assert.equal(res.status, 0, out);
      assert.match(out, /\[PASS\] G11:PR-SIZE/);
    });
  });

  it('stays quiet for a property access on another object', () => {
    scenario({ 'src/core/e.js': "'use strict';\nmodule.exports = (o) => o.stripe.foo.bar(1);\n" }, 'add', (res, out) => {
      assert.equal(res.status, 0, out);
      assert.doesNotMatch(out, /BLOCKED\] G1/);
    });
  });
});

const IMM_TRAILER = (files, quote = 'yes, change the guardrail', date = TODAY) => `Immutable-Change-Authorized: Craig ${date} "${quote}" files=${files}`;
const g4Blocked = (res, out) => { assert.notEqual(res.status, 0, out); assert.match(out, /\[BLOCKED\] G4:IMMUTABLE/); };

describe('G4:IMMUTABLE owner sign-off trailer', () => {
  it('blocks an immutable file with no trailer', () => {
    scenario({ CODEOWNERS: '* @someone-else\n' }, 'edit owners', g4Blocked);
  });

  it('passes (owner-authorized) only for the exact file the trailer lists', () => {
    scenario({ CODEOWNERS: '* @someone-else\n' }, `edit owners\n\n${IMM_TRAILER('CODEOWNERS')}`, (res, out) => {
      assert.match(out, /PASSED \(owner-authorized\)\] G4:IMMUTABLE/);
      assert.match(out, /Craig \d{4}-\d{2}-\d{2}\) CODEOWNERS: "yes, change the guardrail"/);
    });
    scenario({ CODEOWNERS: '* @someone-else\n' }, `edit owners\n\n${IMM_TRAILER('eslint.config.mjs')}`, g4Blocked);
  });

  it('a Zero-Touch trailer never releases an immutable file', () => {
    scenario({ CODEOWNERS: '* @someone-else\n' }, `edit owners\n\n${TRAILER('CODEOWNERS')}`, g4Blocked);
  });

  it('never releases test weakening, even with a trailer for that file', () => {
    const f = 'tests/x.test.js';
    // Built from parts so this test file does not itself carry the skip shape G4 forbids.
    const skipLine = ['it', 'skip'].join('.') + "('x', () => {});\n";
    scenario({ [f]: skipLine }, `weaken\n\n${IMM_TRAILER(f)}`, g4Blocked);
  });

  it('blocks a malformed immutable trailer', () => {
    scenario({ CODEOWNERS: '* @someone-else\n' }, 'edit owners\n\nImmutable-Change-Authorized: Craig 2026-11-29 files=CODEOWNERS', g4Blocked);
  });
});
