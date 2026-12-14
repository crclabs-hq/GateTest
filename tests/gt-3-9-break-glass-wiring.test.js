'use strict';

// Control-pair wiring tests for [GT-3.9]:
//   - scripts/ops/break-glass-deploy-verify.js CLI (0=PASSED, 1=BLOCKED, 2=NOT CHECKED)
//   - scripts/ops/break-glass-deploy.sh pre-flight gated mirror pull-deploy wrapper
//   - docs/deploy/PULL-DEPLOY.md + docs/deploy/BREAK-GLASS-DEPLOY.md runbook integrity

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const docTruth = require('../scripts/ops/doc-truth');

const ROOT = path.resolve(__dirname, '..');
const VERIFIER_CLI = path.join(ROOT, 'scripts', 'ops', 'break-glass-deploy-verify.js');
const WRAPPER_SH = path.join(ROOT, 'scripts', 'ops', 'break-glass-deploy.sh');
const PULL_DEPLOY_SH = path.join(ROOT, 'scripts', 'deploy', 'pull-deploy.sh');
const PULL_DEPLOY_DOC = path.join(ROOT, 'docs', 'deploy', 'PULL-DEPLOY.md');
const BREAK_GLASS_DOC = path.join(ROOT, 'docs', 'deploy', 'BREAK-GLASS-DEPLOY.md');

const HAVE_BASH = spawnSync('bash', ['--version'], { stdio: 'ignore' }).status === 0;
const HAVE_MKFIFO = spawnSync('mkfifo', ['--help'], { stdio: 'ignore' }).error == null;

function makeSignedBundleFixture(overrides = {}) {
  const dir = makeTempDir('gt-3-9-wiring-');
  const bundlePath = path.join(dir, 'release-v1.tar.gz');
  const manifestPath = path.join(dir, 'manifest.json');
  const pubKeyPath = path.join(dir, 'release.pub.pem');
  const sigPath = path.join(dir, 'manifest.sig');

  const bundleBytes = Buffer.from(overrides.bundleText || 'gatetest-offline-release-payload-v1');
  fs.writeFileSync(bundlePath, bundleBytes);
  const sha256 = crypto.createHash('sha256').update(bundleBytes).digest('hex');

  const manifest = {
    commitSha: '1234567890abcdef1234567890abcdef12345678',
    builtAt: '2026-12-07T00:00:00Z',
    version: '2.1.0',
    nodeVersion: 'v22.11.0',
    sha256,
    ...(overrides.manifest || {}),
  };
  const manifestRaw = overrides.manifestRaw !== undefined ? overrides.manifestRaw : JSON.stringify(manifest, null, 2);
  fs.writeFileSync(manifestPath, manifestRaw);

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' });
  const signatureBase64 = crypto.sign(null, Buffer.from(manifestRaw), privateKey).toString('base64');
  fs.writeFileSync(pubKeyPath, publicKeyPem);
  fs.writeFileSync(sigPath, `${signatureBase64}\n`);

  return { dir, bundlePath, manifestPath, pubKeyPath, sigPath, sha256, signatureBase64 };
}

function runVerifier(args) {
  const res = spawnSync(process.execPath, [VERIFIER_CLI, ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

describe('[GT-3.9] scripts/ops/break-glass-deploy-verify.js CLI', () => {
  it('--help prints usage and exits 0', () => {
    const out = execFileSync(process.execPath, [VERIFIER_CLI, '--help'], { cwd: ROOT, encoding: 'utf8' });
    assert.match(out, /Usage: node scripts\/ops\/break-glass-deploy-verify\.js/);
    assert.match(out, /0 = PASSED \| 1 = BLOCKED \| 2 = NOT CHECKED/);
  });

  it('NEGATIVE CONTROL: valid signed bundle passes via execFileSync (exit 0, signatureVerified true)', () => {
    const f = makeSignedBundleFixture();
    const out = execFileSync(process.execPath, [
      VERIFIER_CLI, 'verify',
      '--bundle', f.bundlePath,
      '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256,
      '--public-key-file', f.pubKeyPath,
      '--signature-file', f.sigPath,
      '--require-signature',
      '--json',
    ], { cwd: ROOT, encoding: 'utf8' });
    const parsed = JSON.parse(out);
    assert.equal(parsed.status, 'PASSED');
    assert.equal(parsed.reason, 'verified');
    assert.equal(parsed.signatureVerified, true);
    assert.equal(parsed.networkCallsRequired, 0);
    assert.equal(parsed.sha256, f.sha256);
    assert.equal(parsed.metadata.version, '2.1.0');
  });

  it('POSITIVE CONTROL: tampered bundle, bad signature, missing required signature, and symlink key exit 1 (BLOCKED)', () => {
    const f = makeSignedBundleFixture();

    const missingReqSig = runVerifier([
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--require-signature', '--json',
    ]);
    assert.equal(missingReqSig.code, 1);
    assert.equal(JSON.parse(missingReqSig.stdout).status, 'BLOCKED');
    assert.equal(JSON.parse(missingReqSig.stdout).reason, 'signature_required');

    const keyLink = path.join(f.dir, 'key-link.pem');
    fs.symlinkSync(f.pubKeyPath, keyLink);
    const symKey = runVerifier([
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--public-key-file', keyLink, '--signature', f.signatureBase64, '--json',
    ]);
    assert.equal(symKey.code, 1);
    assert.equal(JSON.parse(symKey.stdout).reason, 'public_key_symlink_not_allowed');

    fs.writeFileSync(f.bundlePath, 'tampered-release-bytes');
    const tampered = runVerifier([
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--public-key-file', f.pubKeyPath, '--signature-file', f.sigPath, '--json',
    ]);
    assert.equal(tampered.code, 1);
    assert.equal(JSON.parse(tampered.stdout).status, 'BLOCKED');
    assert.equal(JSON.parse(tampered.stdout).reason, 'sha256_mismatch');

    const badSigFixture = makeSignedBundleFixture();
    fs.appendFileSync(badSigFixture.manifestPath, ' ');
    const badSig = runVerifier([
      'verify', '--bundle', badSigFixture.bundlePath, '--manifest', badSigFixture.manifestPath,
      '--expected-sha256', badSigFixture.sha256, '--public-key-file', badSigFixture.pubKeyPath,
      '--signature-file', badSigFixture.sigPath, '--json',
    ]);
    assert.equal(badSig.code, 1);
    assert.equal(JSON.parse(badSig.stdout).reason, 'invalid_signature');
  });

  it('THREE-STATE HONESTY: missing bundle, missing manifest, missing flags, or unknown flag exit 2 (NOT CHECKED)', () => {
    const f = makeSignedBundleFixture();
    const noBundle = runVerifier([
      'verify', '--bundle', path.join(f.dir, 'absent.tar.gz'), '--manifest', f.manifestPath, '--expected-sha256', f.sha256, '--json',
    ]);
    assert.equal(noBundle.code, 2);
    assert.equal(JSON.parse(noBundle.stdout).status, 'NOT CHECKED');

    const noManifest = runVerifier([
      'verify', '--bundle', f.bundlePath, '--manifest', path.join(f.dir, 'absent.json'), '--expected-sha256', f.sha256, '--json',
    ]);
    assert.equal(noManifest.code, 2);
    assert.equal(JSON.parse(noManifest.stdout).status, 'NOT CHECKED');

    const noArgs = runVerifier(['--json']);
    assert.equal(noArgs.code, 2);
    assert.equal(JSON.parse(noArgs.stdout).status, 'NOT CHECKED');

    const badFlag = runVerifier(['--nonexistent-flag']);
    assert.equal(badFlag.code, 2);
    assert.match(badFlag.stderr, /Unknown argument/);

    for (const badBool of ['--help=1', '--json=false', '--require-signature=false']) {
      const r = runVerifier(['verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath, badBool]);
      assert.equal(r.code, 2, `${badBool} must exit 2`);
      assert.match(r.stderr, /does not accept a value/);
    }
  });

  it('FIFO DoS protection: named pipe passed to --public-key-file or --releases-file exits 2 promptly via O_NONBLOCK', { skip: !HAVE_MKFIFO }, () => {
    const f = makeSignedBundleFixture();
    const fifoPath = path.join(f.dir, 'hang-trap.fifo');
    const mk = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    assert.equal(mk.status, 0, mk.stderr);
    try {
      const keyRes = spawnSync(process.execPath, [
        VERIFIER_CLI, 'verify',
        '--bundle', f.bundlePath, '--manifest', f.manifestPath,
        '--expected-sha256', f.sha256, '--public-key-file', fifoPath,
        '--signature-file', f.sigPath, '--json',
      ], { cwd: ROOT, encoding: 'utf8', timeout: 5000 });
      assert.equal(keyRes.signal, null, 'verifier must not hang on a FIFO');
      assert.equal(keyRes.status, 2, keyRes.stdout + keyRes.stderr);
      const keyPayload = JSON.parse(keyRes.stdout);
      assert.equal(keyPayload.status, 'NOT CHECKED');
      assert.match(keyPayload.reason, /^public_key_(?:not_regular_file|unreadable_file)$/);

      const relRes = spawnSync(process.execPath, [
        VERIFIER_CLI, 'select-lkg', '--releases-file', fifoPath, '--json',
      ], { cwd: ROOT, encoding: 'utf8', timeout: 5000 });
      assert.equal(relRes.signal, null, 'select-lkg must not hang on a FIFO');
      assert.equal(relRes.status, 2, relRes.stdout + relRes.stderr);
      const relPayload = JSON.parse(relRes.stdout);
      assert.equal(relPayload.status, 'NOT CHECKED');
      assert.match(relPayload.reason, /^releases_(?:not_regular_file|unreadable_file)$/);
    } finally {
      fs.rmSync(fifoPath, { force: true });
    }
  });

  it('select-lkg & plan-switch control pairs enforce 3-state exit codes and containment', () => {
    const dir = makeTempDir('gt-3-9-lkg-');
    const releasesDir = path.join(dir, 'releases');
    const relGood = path.join(releasesDir, 'rel-2026-12-05');
    const outsideDir = path.join(dir, 'outside');
    const currentSymlink = path.join(dir, 'current');
    fs.mkdirSync(relGood, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const invPath = path.join(dir, 'releases.json');
    fs.writeFileSync(invPath, JSON.stringify({
      releases: [
        { id: 'rel-2026-12-07', builtAt: '2026-12-07T00:00:00Z', verified: true, healthPassed: true },
        { id: 'rel-2026-12-05', builtAt: '2026-12-05T00:00:00Z', verified: true, healthPassed: true },
        { id: 'rel-unverified', builtAt: '2026-12-06T00:00:00Z', verified: false, healthPassed: true },
      ],
    }));

    const lkg = runVerifier([
      'select-lkg', '--releases-file', invPath, '--current-release', 'rel-2026-12-07',
      '--now', '2026-12-07T12:00:00Z', '--json',
    ]);
    assert.equal(lkg.code, 0, lkg.stdout + lkg.stderr);
    assert.equal(JSON.parse(lkg.stdout).release.id, 'rel-2026-12-05');

    const plan = runVerifier([
      'plan-switch', '--releases-file', invPath, '--current-release', 'rel-2026-12-07',
      '--now', '2026-12-07T12:00:00Z', '--releases-dir', releasesDir, '--current-symlink', currentSymlink, '--json',
    ]);
    assert.equal(plan.code, 0, plan.stdout + plan.stderr);
    const planJson = JSON.parse(plan.stdout);
    assert.equal(planJson.status, 'PASSED');
    assert.equal(planJson.steps.length, 2);
    assert.match(planJson.steps[0].command, /^ln -sfn /);
    assert.match(planJson.steps[1].command, /^mv -Tf /);

    const escapePlan = runVerifier([
      'plan-switch', '--target-release', '../outside',
      '--releases-dir', releasesDir, '--current-symlink', currentSymlink, '--json',
    ]);
    assert.equal(escapePlan.code, 1);
    assert.equal(JSON.parse(escapePlan.stdout).status, 'BLOCKED');

    const malformedPath = path.join(dir, 'bad.json');
    fs.writeFileSync(malformedPath, '{not-json');
    const badJson = runVerifier(['select-lkg', '--releases-file', malformedPath, '--json']);
    assert.equal(badJson.code, 1);
    assert.equal(JSON.parse(badJson.stdout).reason, 'invalid_releases_json');

    const missingInv = runVerifier(['select-lkg', '--releases-file', path.join(dir, 'missing.json'), '--json']);
    assert.equal(missingInv.code, 2);
    assert.equal(JSON.parse(missingInv.stdout).status, 'NOT CHECKED');
  });
});

describe('[GT-3.9] scripts/ops/break-glass-deploy.sh & scripts/deploy/pull-deploy.sh wiring', () => {
  it('bash -n syntax check passes for both break-glass-deploy.sh and pull-deploy.sh', { skip: !HAVE_BASH }, () => {
    for (const script of [WRAPPER_SH, PULL_DEPLOY_SH]) {
      const r = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
      assert.equal(r.status, 0, `${script}: ${r.stderr}`);
    }
  });

  it('gate control pair: --run-pull-deploy invokes pull-deploy ONLY when verifier exits 0, never on exit 1 or 2', { skip: !HAVE_BASH }, () => {
    const f = makeSignedBundleFixture();
    const stubPath = path.join(f.dir, 'stub-pull-deploy.sh');
    const markerPath = path.join(f.dir, 'pull-deploy-invoked.env');
    fs.writeFileSync(stubPath, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `printf 'ORIGIN=%s\\nCI_SOURCE=%s\\nRETRY=%s\\n' "$PULL_DEPLOY_EXPECTED_ORIGIN" "$PULL_DEPLOY_CI_SOURCE" "$PULL_DEPLOY_RETRY_NOW" > "${markerPath}"`,
      'exit 0',
    ].join('\n'), { mode: 0o755 });

    const mirrorUrl = 'https://github.com/crclabs-hq/GateTest';
    const baseEnv = { ...process.env, BREAK_GLASS_PULL_DEPLOY_SCRIPT: stubPath };

    // NEGATIVE CONTROL: valid signed bundle passes verification and invokes pull-deploy stub.
    const ok = spawnSync('bash', [
      WRAPPER_SH, '--run-pull-deploy', '--mirror-origin', mirrorUrl,
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--public-key-file', f.pubKeyPath,
      '--signature-file', f.sigPath, '--require-signature',
    ], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(fs.existsSync(markerPath), true, 'pull-deploy must be invoked after PASSED verification');
    const recorded = fs.readFileSync(markerPath, 'utf8');
    assert.match(recorded, /^ORIGIN=https:\/\/github\.com\/crclabs-hq\/GateTest$/m);
    assert.match(recorded, /^CI_SOURCE=github$/m);
    assert.match(recorded, /^RETRY=1$/m);

    // POSITIVE CONTROL: tampered bundle exits 1 and NEVER invokes pull-deploy.
    fs.rmSync(markerPath);
    fs.writeFileSync(f.bundlePath, 'tampered-after-pass');
    const blocked = spawnSync('bash', [
      WRAPPER_SH, '--run-pull-deploy', '--mirror-origin', mirrorUrl,
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--public-key-file', f.pubKeyPath,
      '--signature-file', f.sigPath, '--require-signature',
    ], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
    assert.equal(blocked.status, 1, blocked.stdout + blocked.stderr);
    assert.equal(fs.existsSync(markerPath), false, 'pull-deploy MUST NOT run when verifier returns BLOCKED');

    // THREE-STATE CONTROL: missing manifest exits 2 and NEVER invokes pull-deploy.
    const unchecked = spawnSync('bash', [
      WRAPPER_SH, '--run-pull-deploy', '--mirror-origin', mirrorUrl,
      'verify', '--bundle', f.bundlePath, '--manifest', path.join(f.dir, 'absent.json'),
      '--expected-sha256', f.sha256,
    ], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
    assert.equal(unchecked.status, 2, unchecked.stdout + unchecked.stderr);
    assert.equal(fs.existsSync(markerPath), false, 'pull-deploy MUST NOT run when verifier returns NOT CHECKED');
  });

  it('bypass controls: --help=1, --help, select-lkg, plan-switch, and invalid --mirror-origin fail closed and NEVER invoke pull-deploy', { skip: !HAVE_BASH }, () => {
    const f = makeSignedBundleFixture();
    const stubPath = path.join(f.dir, 'stub-pull-deploy.sh');
    const markerPath = path.join(f.dir, 'pull-deploy-bypass-check.env');
    const invPath = path.join(f.dir, 'releases.json');
    fs.writeFileSync(invPath, JSON.stringify({
      releases: [{ id: 'rel-1', builtAt: '2026-12-06T00:00:00Z', verified: true, healthPassed: true }],
    }));
    fs.writeFileSync(stubPath, [
      '#!/usr/bin/env bash',
      'set -euo pipefail',
      `printf 'ORIGIN=%s\\n' "$PULL_DEPLOY_EXPECTED_ORIGIN" > "${markerPath}"`,
      'exit 0',
    ].join('\n'), { mode: 0o755 });

    const baseEnv = { ...process.env, BREAK_GLASS_PULL_DEPLOY_SCRIPT: stubPath };
    const goodMirror = 'https://github.com/crclabs-hq/GateTest';

    // Help / boolean smuggling and non-verify subcommands MUST fail closed.
    const bypassAttempts = [
      { label: '--help=1', expected: 2, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, '--help=1'] },
      { label: '--help with --run-pull-deploy', expected: 2, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, '--help'] },
      { label: 'verify --help=1', expected: 2, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, 'verify', '--help=1'] },
      { label: 'verify --json=false', expected: 2, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, 'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath, '--expected-sha256', f.sha256, '--json=false'] },
      { label: 'select-lkg subcommand', expected: 1, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, 'select-lkg', '--releases-file', invPath] },
      { label: 'plan-switch subcommand', expected: 1, args: ['--run-pull-deploy', '--mirror-origin', goodMirror, 'plan-switch', '--target-release', 'rel-1'] },
    ];
    for (const attempt of bypassAttempts) {
      const r = spawnSync('bash', [WRAPPER_SH, ...attempt.args], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
      assert.equal(r.status, attempt.expected, `${attempt.label}: got ${r.status} (${r.stdout}${r.stderr})`);
      assert.equal(fs.existsSync(markerPath), false, `${attempt.label} MUST NEVER invoke pull-deploy`);
    }

    // Invalid --mirror-origin schemes / shapes MUST fail closed (exit 1) and NEVER invoke pull-deploy.
    const badMirrors = [
      'http://github.com/crclabs-hq/GateTest',
      'file:///tmp/repo',
      'https://github.com/crclabs-hq/GateTest extra',
      '-bad-flag',
      'https://github.com',
      'https://user:pass@github.com/crclabs-hq/GateTest',
    ];
    for (const badOrigin of badMirrors) {
      const r = spawnSync('bash', [
        WRAPPER_SH, '--run-pull-deploy', '--mirror-origin', badOrigin,
        'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
        '--expected-sha256', f.sha256, '--public-key-file', f.pubKeyPath,
        '--signature-file', f.sigPath, '--require-signature',
      ], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
      assert.equal(r.status, 1, `bad mirror ${JSON.stringify(badOrigin)} must exit 1, got ${r.status}`);
      assert.equal(fs.existsSync(markerPath), false, `bad mirror ${JSON.stringify(badOrigin)} MUST NEVER invoke pull-deploy`);
    }

    // NEGATIVE CONTROL: valid SSH mirror URL (git@host:path) succeeds after verified bundle.
    const sshMirror = 'git@github.com:crclabs-hq/GateTest.git';
    const sshOk = spawnSync('bash', [
      WRAPPER_SH, '--run-pull-deploy', '--mirror-origin', sshMirror,
      'verify', '--bundle', f.bundlePath, '--manifest', f.manifestPath,
      '--expected-sha256', f.sha256, '--public-key-file', f.pubKeyPath,
      '--signature-file', f.sigPath, '--require-signature',
    ], { cwd: ROOT, env: baseEnv, encoding: 'utf8' });
    assert.equal(sshOk.status, 0, sshOk.stdout + sshOk.stderr);
    assert.equal(fs.existsSync(markerPath), true);
    assert.match(fs.readFileSync(markerPath, 'utf8'), /^ORIGIN=git@github\.com:crclabs-hq\/GateTest\.git$/m);
  });
});

describe('[GT-3.9] docs/deploy/PULL-DEPLOY.md and docs/deploy/BREAK-GLASS-DEPLOY.md runbook integrity', () => {
  it('both runbook docs are dated 2026-12-07, reference the verifier and wrapper, and have zero broken citations', () => {
    const pullDoc = fs.readFileSync(PULL_DEPLOY_DOC, 'utf8');
    const bgDoc = fs.readFileSync(BREAK_GLASS_DOC, 'utf8');

    assert.match(pullDoc, /\*\*Last updated:\*\*\s*(?:2026-12-(?:0[7-9]|[12]\d|3[01])|202[7-9]-\d{2}-\d{2})/);
    assert.match(pullDoc, /## Break-glass deploy/);
    assert.match(pullDoc, /docs\/deploy\/BREAK-GLASS-DEPLOY\.md/);
    assert.match(pullDoc, /scripts\/ops\/break-glass-deploy-verify\.js/);
    assert.match(pullDoc, /scripts\/ops\/break-glass-deploy\.sh/);
    assert.match(pullDoc, /src\/core\/break-glass-deploy-verify\.js/);

    assert.match(bgDoc, /\*\*Last updated:\*\*\s*2026-12-07/);
    assert.match(bgDoc, /scripts\/ops\/break-glass-deploy-verify\.js/);
    assert.match(bgDoc, /scripts\/ops\/break-glass-deploy\.sh/);
    assert.match(bgDoc, /src\/core\/break-glass-deploy-verify\.js/);
    assert.match(bgDoc, /git -C \/opt\/gatetest remote set-url origin/);

    const broken = docTruth.brokenCitations('docs/deploy/BREAK-GLASS-DEPLOY.md', bgDoc, { root: ROOT });
    assert.deepEqual(broken, [], `broken citations in BREAK-GLASS-DEPLOY.md: ${broken.map((b) => b.message).join('; ')}`);

    const retired = new RegExp(['glue', 'cron'].join('') + '|\\b' + ['cront', 'ech'].join('') + '\\b|\\b' + ['hetz', 'ner'].join('') + '\\b', 'i');
    assert.doesNotMatch(bgDoc, retired, 'BREAK-GLASS-DEPLOY.md must stay vendor-neutral with zero retired names');
  });
});
