'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const standing = require('../src/core/rule-standing');
const { RULES, auditCbomPqc, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/cbom-pqc-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-cbom-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cbom-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('cbom-pqc-auditor control pairs', () => {
  it('flags broken MD5, ECB, weak PBKDF2, static IV, and RSA-1024 as ADVISORY (no rule has standing) with CycloneDX 1.6 CBOM', () => {
    withTempDir({
      'legacy.js': [
        "const h = crypto.createHash('md5').update('x').digest('hex');",
        "const c = crypto.createCipheriv('aes-128-ecb', key, Buffer.alloc(16, 0));",
        "const dk = crypto.pbkdf2Sync(pw, salt, 1000, 32, 'sha256');",
        "const pair = crypto.generateKeyPairSync('rsa', { modulusLength: 1024 });",
      ].join('\n'),
      'legacy.py': "import hashlib\nd = hashlib.sha1(b'abc').hexdigest()\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'ADVISORY');
      assert.equal(r.summary.blocking, 0);
      assert.ok(r.summary.advisory >= 5 && r.summary.brokenAssets >= 5);
      const rules = new Set(r.findings.map((f) => f.rule));
      assert.ok(rules.has(RULES.BROKEN) && rules.has(RULES.WEAK_KDF_IV));
      assert.equal(r.cbom.bomFormat, 'CycloneDX');
      assert.equal(r.cbom.specVersion, '1.6');
      assert.ok(r.cbom.components.every((c) => c.type === 'cryptographic-asset' && c.cryptoProperties.algorithmProperties.primitive));
    });
  });

  it('flags quantum-vulnerable RSA-2048, ECDSA P-256, and X25519 as ADVISORY with CNSA 2.0 targets', () => {
    withTempDir({ 'tls.ts': "crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });\nconst c = 'P-256'; const k = 'X25519';\n" }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'ADVISORY');
      assert.equal(r.summary.blocking, 0);
      assert.equal(r.summary.advisory, 3);
      assert.equal(r.summary.quantumVulnerableAssets, 3);
      assert.ok(r.findings.every((f) => f.rule === RULES.QUANTUM && /ML-KEM-1024|ML-DSA-87|SLH-DSA/.test(f.guidance)));
    });
  });

  it('passes clean AES-256-GCM + SHA-384 + ML-KEM-1024 + ML-DSA-87 and ignores commented-out MD5', () => {
    withTempDir({
      'pqc.js': [
        "// old: crypto.createHash('md5')",
        "const enc = crypto.createCipheriv('aes-256-gcm', key, crypto.randomBytes(12));",
        "const digest = crypto.createHash('sha384').update(data).digest('hex');",
        "const kem = 'ML-KEM-1024'; const sig = 'ML-DSA-87';",
        "const dk = crypto.pbkdf2Sync(pw, salt, 600000, 32, 'sha384');",
      ].join('\n'),
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'PASSED');
      assert.equal(r.findings.length, 0);
      assert.equal(r.summary.brokenAssets, 0);
      assert.equal(r.summary.quantumVulnerableAssets, 0);
      assert.ok(r.summary.pqcReadyAssets >= 4);
      const names = new Set(r.cbom.components.map((c) => c.name));
      assert.ok(names.has('AES-256-GCM') && names.has('SHA-384') && names.has('ML-KEM-1024') && names.has('ML-DSA-87') && !names.has('MD5'));
      assert.equal(formatSarif(r).version, '2.1.0');
      assert.match(formatMarkdown(r), /PASSED/);
    });
  });

  it('returns NOT CHECKED for empty directory or files with no crypto signals', () => {
    withTempDir({}, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.summary.cryptoAssets, 0);
    });
    withTempDir({ 'plain.js': 'export const sum = (a, b) => a + b;\n' }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'NOT CHECKED');
      assert.equal(r.summary.filesAudited, 1);
      assert.equal(r.summary.cryptoAssets, 0);
    });
  });

  it('CLI supports json/cbom/md/sarif, --strict, --out, and Ed25519 DSSE signing + tamper rejection', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    withTempDir({ 'app.js': "const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });\n", 'key.pem': privateKey }, (dir) => {
      const outPath = path.join(dir, 'report.json');
      const target = path.join(dir, 'app.js');
      const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
      assert.equal(run(['--target', target, '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outPath]).status, 0);
      const report = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(report.status, 'ADVISORY');
      assert.equal(verifyDsse(report.dsse, publicKey).verified, true);
      assert.equal(verifyDsse({ ...report.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
      assert.equal(verifyDsse(signDsse(report, privateKey), publicKey).ok, true);
      assert.equal(run(['--target', target, '--strict']).status, 1);
      assert.equal(JSON.parse(run(['--target', target, '--format', 'cbom']).stdout).specVersion, '1.6');
      assert.equal(JSON.parse(run(['--target', target, '--format', 'sarif']).stdout).version, '2.1.0');
      assert.match(run(['--target', target, '--format', 'md']).stdout, /ADVISORY/);
    });
  });

  it('regression: blocking only for a rule with proven standing in the ledger', () => {
    withTempDir({ 'legacy.js': "crypto.createHash('md5');\n" }, (dir) => {
      const ledgerPath = path.join(dir, 'ledger.json');
      fs.writeFileSync(ledgerPath, JSON.stringify({ rules: [{ ruleId: RULES.BROKEN, module: 'tlsSecurity', tp: 200, fp: 0, controlPairs: 1 }] }));
      standing._useLedger(ledgerPath);
      try {
        const r = auditCbomPqc(dir);
        assert.equal(r.status, 'BLOCKED');
        assert.equal(r.summary.blocking, 1);
      } finally { standing._resetCache(); }
    });
  });

  it('regression: scans .tsx .jsx .mjs .cjs and lists unread file types under notChecked', () => {
    withTempDir({
      'a.tsx': "crypto.createHash('md5');\n", 'b.jsx': "crypto.createHash('md5');\n", 'c.mjs': "crypto.createHash('md5');\n", 'd.cjs': "crypto.createHash('md5');\n",
      'x.php': "<?php md5($a);\n", 'y.rb': "Digest::MD5\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.summary.filesAudited, 4);
      assert.equal(r.findings.filter((f) => f.rule === RULES.BROKEN).length, 4);
      assert.deepEqual(r.notChecked.map((n) => n.path), ['*.php', '*.rb']);
    });
  });

  it('regression: algorithm passed via a config variable is resolved (advisory) or reported not checked, never silent', () => {
    withTempDir({
      'config/all.js': "module.exports = { cryptoAlgo: \"aes256\", cryptoKey: 'k' };\n",
      'dao.js': "const cipher = crypto.createCipheriv(config.cryptoAlgo, config.cryptoKey, config.iv);\nconst d = crypto.createDecipheriv(config.unknownAlgo, k, iv);\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      const f = r.findings.find((x) => x.rule === RULES.INDIRECT);
      assert.ok(f && f.blocking === false && f.file === 'dao.js' && /aes256/.test(f.message) && /CBC/.test(f.message));
      assert.ok(r.cbom.components.some((c) => c.name === 'AES256'));
      assert.ok(r.notChecked.some((n) => /config\.unknownAlgo/.test(n.reason) && /not checked/.test(n.reason)));
    });
    withTempDir({ 'ok.js': "crypto.createCipheriv('aes-256-gcm', key, crypto.randomBytes(12));\n" }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.findings.length, 0);
      assert.equal(r.notChecked.length, 0);
    });
  });

  it('regression: an indirect cipher algorithm resolves only against a literal in the same file (or a config file for config.x)', () => {
    withTempDir({
      'a/enc.js': "const c = crypto.createCipheriv(opts.algorithm, key, iv);\n",
      'a/jwt.js': "module.exports = { algorithm: 'RS256' };\n",
      'b/enc.js': "const c = crypto.createCipheriv(algo, key, iv);\n",
      'b/other.js': "const x = { algo: 'des-ecb' };\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.findings.filter((f) => f.rule === RULES.INDIRECT).length, 0);
      assert.equal(r.notChecked.filter((n) => /passed as/.test(n.reason)).length, 2);
    });
    withTempDir({ 'own.js': "const algo = 'aes-256-ecb';\ncrypto.createCipheriv(algo, key, iv);\n" }, (dir) => {
      const f = auditCbomPqc(dir).findings.find((x) => x.rule === RULES.INDIRECT);
      assert.ok(f && /ECB|broken/i.test(f.message));
    });
  });

  it('regression: an unresolved indirect cipher never yields PASSED', () => {
    withTempDir({
      'cfg.js': "const a = { alg: 'aes-256-gcm' }; const b = { alg: 'aes-128-gcm' };\n",
      'use.js': "crypto.createCipheriv(cfg.alg, k, iv);\nconst h = crypto.createHash('sha384');\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.status, 'NOT CHECKED');
      assert.ok(r.notChecked.some((n) => /multiple literal values|no literal/.test(n.reason)));
    });
  });

  it('regression: cross-file config resolution needs a cipher-specific key and ignores token/signing literals', () => {
    withTempDir({
      'config.js': "module.exports = { jwt: { algorithm: 'RS256' }, cryptoAlgo: 'aes-256-gcm' };\n",
      'use.js': "crypto.createCipheriv(config.algorithm, k, iv);\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.findings.filter((f) => f.rule === RULES.INDIRECT).length, 0);
      assert.ok(r.notChecked.some((n) => /config\.algorithm/.test(n.reason)));
      assert.notEqual(r.status, 'PASSED');
    });
    withTempDir({
      'config.js': "module.exports = { token: { cryptoAlgo: 'des-ecb' } };\n",
      'use.js': "crypto.createCipheriv(config.cryptoAlgo, k, iv);\n",
    }, (dir) => {
      const r = auditCbomPqc(dir);
      assert.equal(r.findings.filter((f) => f.rule === RULES.INDIRECT).length, 0);
      assert.ok(r.notChecked.some((n) => /config\.cryptoAlgo/.test(n.reason)));
    });
  });
});
