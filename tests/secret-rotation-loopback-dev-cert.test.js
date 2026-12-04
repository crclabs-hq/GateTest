'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const SecretRotationModule = require('../src/modules/secret-rotation');
const { isLoopbackDevPrivateKeyAt, isLoopbackHost } = require('../src/core/loopback-dev-cert');
const { TestResult } = require('../src/core/runner');

function genSelfSigned(tmpDir, name, subj, extArg = null, extraArgs = []) {
  const keyPath = path.join(tmpDir, `${name}.key`);
  const certPath = path.join(tmpDir, `${name}.crt`);
  const args = [
    'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', ...extraArgs, '-subj', subj,
  ];
  if (extArg) args.push('-addext', extArg);
  execFileSync('openssl', args, { stdio: 'pipe' });
  return {
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8'),
  };
}

function genCaSigned(tmpDir, name, subj) {
  const ca = genSelfSigned(tmpDir, `${name}-ca`, '/CN=Internal Root CA');
  const csrPath = path.join(tmpDir, `${name}.csr`);
  const keyPath = path.join(tmpDir, `${name}.key`);
  const certPath = path.join(tmpDir, `${name}.crt`);
  execFileSync('openssl', [
    'req', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1',
    '-nodes', '-keyout', keyPath, '-out', csrPath, '-subj', subj,
  ], { stdio: 'pipe' });
  execFileSync('openssl', [
    'x509', '-req', '-in', csrPath,
    '-CA', path.join(tmpDir, `${name}-ca.crt`),
    '-CAkey', path.join(tmpDir, `${name}-ca.key`),
    '-CAcreateserial', '-out', certPath, '-days', '1',
  ], { stdio: 'pipe' });
  return {
    ca,
    keyPem: fs.readFileSync(keyPath, 'utf8'),
    certPem: fs.readFileSync(certPath, 'utf8'),
  };
}

async function runSecretRotationOnFile(relPath, content, ageDays = 120) {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-rot-loopback-'));
  try {
    const full = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const oldSec = Math.floor((Date.now() - ageDays * 86400 * 1000) / 1000);
    fs.utimesSync(full, oldSec, oldSec);
    const mod = new SecretRotationModule();
    const res = new TestResult('secretRotation');
    await mod.run(res, { projectRoot: repoDir });
    return res.checks.filter((c) => !c.passed && c.name.startsWith('secret-rotation:stale:private-key:'));
  } finally {
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
}

describe('secret-rotation loopback dev cert control pairs', () => {
  it('isLoopbackHost accepts only loopback hosts', () => {
    assert.equal(isLoopbackHost('localhost'), true);
    assert.equal(isLoopbackHost('*.localhost'), true);
    assert.equal(isLoopbackHost('app.localhost'), true);
    assert.equal(isLoopbackHost('127.0.0.1'), true);
    assert.equal(isLoopbackHost('::1'), true);
    assert.equal(isLoopbackHost('[::1]'), true);
    assert.equal(isLoopbackHost('example.com'), false);
    assert.equal(isLoopbackHost('localhost.evil.com'), false);
    assert.equal(isLoopbackHost('.localhost'), false);
    assert.equal(isLoopbackHost('a..localhost'), false);
    assert.equal(isLoopbackHost('evil.com .localhost'), false);
    assert.equal(isLoopbackHost('-a.localhost'), false);
    assert.equal(isLoopbackHost('*.*.localhost'), false);
    assert.equal(isLoopbackHost('[localhost]'), false);
    assert.equal(isLoopbackHost('[127.0.0.1]'), false);
    assert.equal(isLoopbackHost('10.0.0.1'), false);
    assert.equal(isLoopbackHost('*'), false);
  });

  it('quiet control: inline self-signed CN=localhost pair (including escaped \\n) does not block', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cert-gen-'));
    try {
      const { keyPem, certPem } = genSelfSigned(tmp, 'local', '/O=Dev Server/CN=localhost');
      const swiftStyle = `enum TLS {\n  static let cert = """\n${certPem.replace(/\n/g, '\\n')}\n"""\n  static let key = """\n${keyPem.replace(/\n/g, '\\n')}\n"""\n}\n`;
      assert.equal(isLoopbackDevPrivateKeyAt(swiftStyle, swiftStyle.indexOf('-----BEGIN PRIVATE KEY-----')), true);
      const stale = await runSecretRotationOnFile('Sources/Development/configure.swift', swiftStyle);
      assert.equal(stale.length, 0);

      const sanPair = genSelfSigned(tmp, 'san-local', '/CN=localhost', 'subjectAltName=DNS:localhost,IP:127.0.0.1,IP:::1');
      const sanFile = `${sanPair.certPem}\n${sanPair.keyPem}\n`;
      const staleSan = await runSecretRotationOnFile('src/dev-tls.js', sanFile);
      assert.equal(staleSan.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('positive controls: bare key, decoy cert, non-loopback CN/SAN, NodeGoat-style cert, and CA-signed localhost ALL block', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cert-pos-'));
    try {
      const local = genSelfSigned(tmp, 'local', '/CN=localhost');
      const prod = genSelfSigned(tmp, 'prod', '/CN=api.acme.io');
      const noCn = genSelfSigned(tmp, 'nocn', '/C=AU/ST=Some-State/O=Internet Widgits Pty Ltd');
      const mixedSan = genSelfSigned(tmp, 'mixed', '/CN=localhost', 'subjectAltName=DNS:localhost,DNS:prod.acme.io');
      const caSigned = genCaSigned(tmp, 'ca-local', '/CN=localhost');

      // 1. Bare private key with no cert
      assert.equal((await runSecretRotationOnFile('src/server.key', local.keyPem)).length, 1);
      // 2. Decoy localhost cert paired with a DIFFERENT private key
      assert.equal((await runSecretRotationOnFile('src/decoy.js', `${local.certPem}\n${prod.keyPem}`)).length, 1);
      // 3. Matching self-signed cert for a real domain
      assert.equal((await runSecretRotationOnFile('src/prod.js', `${prod.certPem}\n${prod.keyPem}`)).length, 1);
      // 4. NodeGoat-style self-signed cert with no CN=localhost
      assert.equal((await runSecretRotationOnFile('artifacts/cert/server.pem', `${noCn.certPem}\n${noCn.keyPem}`)).length, 1);
      // 5. SAN mixing localhost with a non-loopback domain
      assert.equal((await runSecretRotationOnFile('src/mixed.js', `${mixedSan.certPem}\n${mixedSan.keyPem}`)).length, 1);
      // 6. CA-signed (non-self-signed) localhost cert
      assert.equal((await runSecretRotationOnFile('src/ca-signed.js', `${caSigned.certPem}\n${caSigned.keyPem}`)).length, 1);
      // 7. Multi-valued RDN smuggled non-loopback CN (even alongside CN=localhost and SAN=DNS:localhost)
      const multiRdn = genSelfSigned(tmp, 'multi-rdn', '/O=dev+CN=evil.com/CN=localhost', 'subjectAltName=DNS:localhost', ['-multivalue-rdn']);
      const multiRdnContent = `${multiRdn.certPem}\n${multiRdn.keyPem}`;
      assert.equal(isLoopbackDevPrivateKeyAt(multiRdnContent, multiRdnContent.indexOf('-----BEGIN PRIVATE KEY-----')), false);
      assert.equal((await runSecretRotationOnFile('src/multi-rdn.js', multiRdnContent)).length, 1);
      // 8. Escaped \+ inside non-CN attribute (no CN, no SAN) must not fabricate a fake CN=localhost
      const escapedPlus = genSelfSigned(tmp, 'escaped-plus', '/O=Corp\\+CN=localhost');
      const escapedPlusContent = `${escapedPlus.certPem}\n${escapedPlus.keyPem}`;
      assert.equal(isLoopbackDevPrivateKeyAt(escapedPlusContent, escapedPlusContent.indexOf('-----BEGIN PRIVATE KEY-----')), false);
      assert.equal((await runSecretRotationOnFile('src/escaped-plus.js', escapedPlusContent)).length, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
