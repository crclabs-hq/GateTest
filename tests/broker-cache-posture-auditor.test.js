'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { auditBrokerCachePosture, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/broker-cache-posture-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-broker-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-broker-audit-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const VULNERABLE_CONFIGS = {
  'redis.conf': 'bind 0.0.0.0\nprotected-mode no\nrequirepass changeme\n',
  'rabbitmq.conf': 'listeners.tcp.default = 5672\nssl_options.verify = verify_none\nloopback_users.guest = false\ndefault_pass = guest\n',
  'kafka/server.properties': 'listeners=PLAINTEXT://0.0.0.0:9092\nallow.everyone.if.no.acl.found=true\nssl.keystore.password=secret\n',
  'nats-server.conf': 'port: 4222\ntoken: "abc123"\n',
};

const HARDENED_CONFIGS = {
  'redis.conf': 'bind 127.0.0.1\nprotected-mode yes\nport 0\ntls-port 6379\nrequirepass S0vereignRed1sKey!2026\n',
  'rabbitmq.conf': 'listeners.tcp = none\nlisteners.ssl.default = 5671\nssl_options.verify = verify_peer\nloopback_users.guest = true\ndefault_pass = R4bbitSovereignKey#99\n',
  'kafka/server.properties': 'listeners=SASL_SSL://0.0.0.0:9093\nallow.everyone.if.no.acl.found=false\nssl.keystore.password=K4fkaKeystorePass!2026\n',
  'nats-server.conf': 'port: 4222\ntls {\n  cert_file: "/etc/nats/cert.pem"\n  key_file: "/etc/nats/key.pem"\n}\nauthorization {\n  token: "N4tsSovereignToken#2026"\n}\n',
};

describe('broker-cache-posture-auditor', () => {
  it('control (fires): vulnerable Redis/RabbitMQ/Kafka/NATS configs trigger all 4 rules and BLOCKED', () => {
    withTempDir(VULNERABLE_CONFIGS, (dir) => {
      const report = auditBrokerCachePosture(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.deepEqual(report.summary, { filesAudited: 4, redis: 1, rabbitmq: 1, kafka: 1, nats: 1, blocking: report.findings.length, advisory: 0 });
      const rules = new Set(report.findings.map((f) => f.rule));
      for (const expected of ['security:redis-unauthenticated-or-exposed', 'tls-security:broker-tls-disabled', 'auth-bypass:broker-default-guest-or-no-auth', 'security:broker-weak-credential']) {
        assert.ok(rules.has(expected), `missing expected rule ${expected}`);
      }
      for (const f of report.findings) assert.ok(!f.message.includes('changeme') && !f.message.includes('abc123'), 'must not leak credential value');
      assert.match(formatMarkdown(report), /`BLOCKED`/);
      const sarif = formatSarif(report);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, report.findings.length);
    });
  });

  it('control (quiet): hardened TLS + ACL + strong-auth configs across all 4 brokers return PASSED with 0 findings', () => {
    withTempDir(HARDENED_CONFIGS, (dir) => {
      const report = auditBrokerCachePosture(dir);
      assert.equal(report.status, 'PASSED');
      assert.deepEqual(report.findings, []);
      assert.deepEqual(report.summary, { filesAudited: 4, redis: 1, rabbitmq: 1, kafka: 1, nats: 1, blocking: 0, advisory: 0 });
    });
  });

  it('four-state honesty: empty directory returns NOT CHECKED and node_modules configs are excluded', () => {
    withTempDir({ 'node_modules/redis.conf': 'protected-mode no\n' }, (dir) => {
      const report = auditBrokerCachePosture(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.filesAudited, 0);
      assert.deepEqual(report.findings, []);
    });
  });

  it('rejects symlinked config files via O_NOFOLLOW', () => {
    withTempDir({ 'outside.txt': 'protected-mode no\n' }, (dir) => {
      fs.symlinkSync(path.join(dir, 'outside.txt'), path.join(dir, 'redis.conf'));
      const report = auditBrokerCachePosture(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.notChecked[0].code, 'SYMLINK_REJECTED');
    });
  });

  it('CLI smoke test: json, md, sarif, Ed25519 DSSE --sign-key verification and tamper rejection', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    withTempDir({ ...HARDENED_CONFIGS, 'sign.pem': kp.privateKey }, (dir) => {
      const outPath = path.join(dir, 'report.json');
      const jsonOut = execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json', '--sign-key', path.join(dir, 'sign.pem'), '--out', outPath], { encoding: 'utf8' });
      const parsed = JSON.parse(jsonOut);
      assert.equal(parsed.status, 'PASSED');
      assert.equal(fs.readFileSync(outPath, 'utf8'), jsonOut);
      assert.equal(verifyDsse(parsed.dsse, kp.publicKey).ok, true);
      assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') }, kp.publicKey).ok, false);
      assert.match(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'md'], { encoding: 'utf8' }), /# GateTest Broker & Cache Security Posture Report/);
      const sarifOut = JSON.parse(execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
      assert.equal(sarifOut.version, '2.1.0');
      assert.deepEqual(sarifOut.runs[0].results, []);
    });

    withTempDir(VULNERABLE_CONFIGS, (dir) => {
      let exitCode = 0;
      try { execFileSync(process.execPath, [CLI, '--target', dir, '--format', 'json'], { encoding: 'utf8' }); }
      catch (err) { exitCode = err.status; assert.equal(JSON.parse(err.stdout).status, 'BLOCKED'); }
      assert.equal(exitCode, 1);
      const wrongPub = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } }).publicKey;
      assert.equal(verifyDsse(signDsse(auditBrokerCachePosture(dir), kp.privateKey), wrongPub).ok, false);
    });
  });
});
