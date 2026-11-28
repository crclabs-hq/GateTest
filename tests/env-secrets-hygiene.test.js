'use strict';
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { ENV_HYGIENE_PREDICATE_TYPE, auditEnvSecretsHygiene, verifyEnvHygieneDsse } = require('../src/core/env-secrets-hygiene');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-env-audit.js');
const tmpDirs = [];

function makeWorkspace(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-hygiene-'));
  tmpDirs.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}

const makeKeypair = () => crypto.generateKeyPairSync('ed25519', {
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function runCli(args) {
  try {
    return { status: 0, stdout: execFileSync(process.execPath, [CLI_PATH, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' };
  } catch (err) {
    return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') };
  }
}

afterEach(() => { while (tmpDirs.length > 0) fs.rmSync(tmpDirs.pop(), { recursive: true, force: true }); });

describe('Sovereign env, .gitignore & key-rotation hygiene verifier', () => {
  it('passes clean workspace with ignored .env*, placeholders, fresh rotation & public key + DSSE sign/verify', () => {
    const kp = makeKeypair();
    const dir = makeWorkspace({
      '.gitignore': 'node_modules/\n.env\n.env*\n!.env.example\n',
      '.env': 'APP_SECRET=local-dev-only\n',
      '.env.local': 'SESSION_TOKEN=local-only\n',
      '.env.example': 'API_KEY=\nJWT_SECRET=CHANGE_ME_BEFORE_DEPLOY\nWEBHOOK_TOKEN=<YOUR_TOKEN>\nDB_PASSWORD=${DB_PASSWORD}\nAPP_NAME=GateTestPortal\n',
      'key-rotation.json': JSON.stringify({ keys: [{ id: 'signing-primary', rotatedAtIso: '2026-11-01T00:00:00Z', maxAgeDays: 90 }] }),
      'certs/release.pub.pem': kp.publicKey,
    });
    const report = auditEnvSecretsHygiene(dir, { nowIso: '2026-11-28T00:00:00Z', privateKeyPem: kp.privateKey });
    assert.equal(report.predicateType, ENV_HYGIENE_PREDICATE_TYPE);
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.equal(report.findings.length, 0);
    assert.match(report.hygieneDigestSha256, /^[0-9a-f]{64}$/);
    const verified = verifyEnvHygieneDsse(report.dsse, kp.publicKey);
    assert.equal(verified.verified, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.hygieneDigestSha256, report.hygieneDigestSha256);
  });

  it('blocks unignored .env, non-placeholder .env.example secret, and committed private key material (redacting values)', () => {
    const synthHeader = ['-----BEGIN', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const synthFooter = ['-----END', 'RSA', 'PRIVATE', 'KEY-----'].join(' ');
    const leakedVal = 'prod9xK7mP2qW8vL4nR6tY3zB5cF1hJ';
    const dir = makeWorkspace({
      '.env': 'DATABASE_URL=postgres://user:pass@db.internal/app\n',
      '.env.example': `PAYMENT_API_KEY=${leakedVal}\n`,
      'config/service.pem': `${synthHeader}\nMIIEowIBAAKCAQEA00000000\n${synthFooter}\n`,
      'tests/fixtures/fake.pem': `${synthHeader}\nIGNORED_TEST_FIXTURE\n${synthFooter}\n`,
    });
    const report = auditEnvSecretsHygiene(dir, { nowIso: '2026-11-28T00:00:00Z' });
    assert.equal(report.verdict, 'BLOCKED');
    assert.equal(report.exitCode, 1);
    const rules = new Set(report.findings.map((f) => f.ruleId));
    assert.ok(rules.has('env-hygiene:unignored-dotenv'));
    assert.ok(rules.has('env-hygiene:non-placeholder-env-example'));
    assert.ok(rules.has('env-hygiene:committed-private-key-material'));
    assert.equal(report.findings.filter((f) => f.file.startsWith('tests/')).length, 0);
    assert.equal(JSON.stringify(report).includes(leakedVal), false);
  });

  it('reports stale key-rotation as ADVISORY by default and BLOCKED under strictRotation', () => {
    const dir = makeWorkspace({
      '.gitignore': '.env*\n',
      'key-rotation.json': JSON.stringify({ keys: [{ id: 'ed25519-prod-1', rotatedAtIso: '2026-01-01T00:00:00Z', maxAgeDays: 90 }] }),
    });
    const advisory = auditEnvSecretsHygiene(dir, { nowIso: '2026-11-28T00:00:00Z' });
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.exitCode, 0);
    assert.equal(advisory.findings[0].ruleId, 'env-hygiene:stale-key-rotation');
    const strict = auditEnvSecretsHygiene(dir, { nowIso: '2026-11-28T00:00:00Z', strictRotation: true });
    assert.equal(strict.verdict, 'BLOCKED');
    assert.equal(strict.exitCode, 1);
  });

  it('enforces four-state honesty on empty dir, refuses symlinked .env.example, and rejects tampered DSSE', () => {
    const emptyRep = auditEnvSecretsHygiene(makeWorkspace({}));
    assert.equal(emptyRep.verdict, 'NOT CHECKED');
    assert.equal(emptyRep.exitCode, 2);
    const outside = makeWorkspace({ 'secret.env': 'API_SECRET=outside9f8e7d6c5b4a3210987654\n' });
    const symDir = makeWorkspace({ '.gitignore': '.env*\n' });
    fs.symlinkSync(path.join(outside, 'secret.env'), path.join(symDir, '.env.example'));
    const symRep = auditEnvSecretsHygiene(symDir);
    assert.ok(symRep.notChecked.some((n) => n.file === '.env.example' && /symlink/i.test(n.reason)));
    const kp = makeKeypair();
    const signed = auditEnvSecretsHygiene(symDir, { privateKeyPem: kp.privateKey });
    const decoded = JSON.parse(Buffer.from(signed.dsse.payload, 'base64').toString('utf8'));
    decoded.predicate.verdict = 'BLOCKED';
    const tampered = { ...signed.dsse, payload: Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64') };
    assert.equal(verifyEnvHygieneDsse(tampered, kp.publicKey).verified, false);
  });
  it('runs bin/gatetest-env-audit.js end to end for sign, atomic --out, verify, strict-rotation & symlink refusal', () => {
    const kp = makeKeypair();
    const keyDir = makeWorkspace({ 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey });
    const cleanDir = makeWorkspace({
      '.gitignore': '.env*\n',
      '.env.example': 'API_TOKEN=YOUR_TOKEN_HERE\n',
      'key-rotation.json': JSON.stringify({ keys: [{ id: 'k1', rotatedAtIso: '2026-11-01T00:00:00Z', maxAgeDays: 90 }] }),
    });
    const outPath = path.join(keyDir, 'audit-out.json');
    const run = runCli(['--dir', cleanDir, '--now', '2026-11-28T00:00:00Z', '--sign-key', path.join(keyDir, 'priv.pem'), '--out', outPath, '--json']);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(JSON.parse(run.stdout).verdict, 'PASSED');
    assert.ok(fs.existsSync(outPath));
    const ver = runCli(['--verify', outPath, '--pubkey', path.join(keyDir, 'pub.pem'), '--json']);
    assert.equal(ver.status, 0, ver.stderr);
    assert.equal(JSON.parse(ver.stdout).verified, true);
    const stale = runCli(['--dir', cleanDir, '--now', '2027-06-01T00:00:00Z', '--strict-rotation', '--json']);
    assert.equal(stale.status, 1);
    assert.equal(JSON.parse(stale.stdout).verdict, 'BLOCKED');
    const symOut = path.join(keyDir, 'sym-out.json');
    fs.symlinkSync(outPath, symOut);
    assert.equal(runCli(['--dir', cleanDir, '--out', symOut]).status, 2);
  });
});
