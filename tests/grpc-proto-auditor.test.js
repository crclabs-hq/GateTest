'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');
const { auditGrpcTarget, formatMarkdown, formatSarif, verifyDsse } = require('../src/core/grpc-proto-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-grpc-audit.js');

function withTmpDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-grpc-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

const VULN_PROTO = [
  'syntax = "proto3"; package acme.v1;',
  'message UserSecret { string password = 1; string api_key = 2 [debug_redact = false]; string name = 3; }',
  'service AdminService {',
  '  rpc DeleteAccount(UserSecret) returns (UserSecret);',
  '  rpc ExportUsers(stream UserSecret) returns (stream UserSecret) { option (google.api.http) = { post: "/v1/export" }; }',
  '}',
].join('\n');

const HARDENED_PROTO = [
  'syntax = "proto3"; package acme.v1;',
  'message UserSecret { string password = 1 [debug_redact = true]; string api_key = 2 [(debug_redact) = true]; string refresh_token = 3 [redact = true]; string name = 4; }',
  'service AdminService {',
  '  rpc DeleteAccount(UserSecret) returns (UserSecret) { option (requires_role) = "superadmin"; }',
  '  rpc ExportUsers(stream UserSecret) returns (stream UserSecret) { option (auth.permission) = "audit:export"; option (max_message_bytes) = 1048576; }',
  '}',
].join('\n');

const VULN_YAML = 'env: production\nserver:\n  tls: false\n  reflection: true\n  max_receive_message_length: -1\n';
const HARDENED_YAML = 'env: production\nserver:\n  tls: true\n  reflection: false\n  max_receive_message_length: 4194304\n';
const VULN_JSON = JSON.stringify({ usePlaintext: true, credentials: 'insecure', maxReceiveMessageLength: 134217728 }, null, 2);

test('control pair (vulnerable): triggers all 4 rules and returns BLOCKED', () => {
  withTmpDir({ 'api/admin.proto': VULN_PROTO, 'config/grpc-server.yaml': VULN_YAML, 'config/grpc-client.json': VULN_JSON }, (dir) => {
    const report = auditGrpcTarget(dir);
    assert.equal(report.status, 'BLOCKED');
    assert.deepEqual({ f: report.summary.filesAudited, p: report.summary.protoFiles, c: report.summary.configFiles, r: report.summary.rpcsAudited }, { f: 3, p: 1, c: 2, r: 2 });
    const rules = new Set(report.findings.map((f) => f.rule));
    assert.ok(rules.has('auth-bypass:grpc-unauthenticated-admin-rpc'));
    assert.ok(rules.has('security:grpc-sensitive-field-unredacted'));
    assert.ok(rules.has('tls-security:grpc-plaintext-or-reflection'));
    assert.ok(rules.has('data-integrity:grpc-unbounded-message-size'));
    assert.ok(report.summary.blocking >= 6 && report.summary.advisory >= 3);
  });
});

test('control pair (hardened): returns PASSED with zero findings', () => {
  const devReflection = JSON.stringify({ env: 'development', tls: true, reflection: true, maxMessageSize: 8388608 });
  withTmpDir({ 'api/admin.proto': HARDENED_PROTO, 'config/grpc-server.yaml': HARDENED_YAML, 'config/grpc-dev.json': devReflection }, (dir) => {
    const report = auditGrpcTarget(dir);
    assert.equal(report.status, 'PASSED');
    assert.equal(report.findings.length, 0);
    assert.equal(report.summary.filesAudited, 3);
    assert.equal(report.summary.blocking, 0);
    assert.equal(report.summary.advisory, 0);
  });
});

test('empty directory and excluded node_modules return NOT CHECKED', () => {
  withTmpDir({ 'node_modules/pkg/bad.proto': VULN_PROTO, 'README.md': '# hello\n' }, (dir) => {
    const report = auditGrpcTarget(dir);
    assert.equal(report.status, 'NOT CHECKED');
    assert.equal(report.summary.filesAudited, 0);
    assert.equal(report.findings.length, 0);
    assert.equal(spawnSync(process.execPath, [BIN, '--target', dir], { encoding: 'utf8' }).status, 0);
  });
});

test('CLI smoke test: json, md, sarif, --strict, and Ed25519 DSSE signing & tamper rejection', () => {
  const advisoryOnly = JSON.stringify({ env: 'production', tls: true, reflection: false, maxReceiveMessageLength: 0 });
  withTmpDir({ 'api/admin.proto': HARDENED_PROTO, 'config/grpc-server.json': advisoryOnly }, (dir) => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const keyPath = path.join(dir, 'sign.pem');
    const outPath = path.join(dir, 'report.json');
    fs.writeFileSync(keyPath, privateKey, { mode: 0o600 });

    const jsonOut = execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'json', '--sign-key', keyPath, '--out', outPath], { encoding: 'utf8' });
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.status, 'ADVISORY');
    assert.deepEqual(JSON.parse(fs.readFileSync(outPath, 'utf8')), parsed);
    assert.equal(verifyDsse(parsed.dsse, publicKey).ok, true);

    const decoded = JSON.parse(Buffer.from(parsed.dsse.payload, 'base64').toString('utf8'));
    const tampered = { ...parsed.dsse, payload: Buffer.from(JSON.stringify({ ...decoded, predicate: { ...decoded.predicate, status: 'PASSED' } })).toString('base64') };
    assert.equal(verifyDsse(tampered, publicKey).ok, false);

    const mdOut = execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'md'], { encoding: 'utf8' });
    assert.match(mdOut, /GateTest gRPC & Protobuf Security Posture Audit/);
    assert.equal(mdOut, formatMarkdown(auditGrpcTarget(dir)));

    const sarifOut = JSON.parse(execFileSync(process.execPath, [BIN, '--target', dir, '--format', 'sarif'], { encoding: 'utf8' }));
    assert.equal(sarifOut.version, '2.1.0');
    assert.deepEqual(sarifOut, formatSarif(auditGrpcTarget(dir)));

    assert.equal(spawnSync(process.execPath, [BIN, '--target', dir, '--strict'], { encoding: 'utf8' }).status, 1);
  });
});
