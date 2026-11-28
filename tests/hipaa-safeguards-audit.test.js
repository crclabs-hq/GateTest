'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { HIPAA_SAFEGUARDS_PREDICATE_TYPE, auditHipaaSafeguards, toSarif, renderMarkdown, signHipaaAuditReport, verifyHipaaAuditEnvelope } = require('../src/core/hipaa-safeguards-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-hipaa-audit.js');
const roots = [];
const genKp = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
function plant(files) {
  const dir = makeTempDir('gt-hipaa-');
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return dir;
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const HARDENED_YAML = [
  'shared_account: false', 'allowSharedLogin: false', 'unique_user_id: true', 'break_glass_audit: true',
  'auto_logoff: true', 'idle_timeout_minutes: 15', 'sessionTimeoutMinutes: 15', 'session_ttl_hours: 8',
  'phi_audit_log: true', 'audit_access: true', 'log_ephi_plaintext: false', 'audit_retention_days: 2555',
  'ephi_encrypted: true', 'integrity_checksums: true', 'backup_encrypted: true',
  'fhir_endpoint: "https://fhir.clinic.example.invalid/r4"', 'hl7_gateway: "ftps://hl7.clinic.example.invalid/in"',
  'docs_url: "http://docs.example.invalid/guide"', 'tls_verify: true', 'rejectUnauthorized: true',
].join('\n');

const CONTROL_PAIRS = [
  { ruleId: 'hipaa-164-312-a-shared-clinical-account', citation: '164.312(a)(2)(i)', bad: { 'auth.yaml': 'shared_account: true\nallowSharedLogin: true\nunique_user_id: false\nbreak_glass_audit: false\n' }, good: { 'auth.yaml': 'shared_account: false\nallowSharedLogin: false\nunique_user_id: true\nbreak_glass_audit: true\n' }, minHits: 4 },
  { ruleId: 'hipaa-164-312-a-auto-logoff-disabled', citation: '164.312(a)(2)(iii)', bad: { 'session.json': JSON.stringify({ auto_logoff: false, idle_timeout_minutes: 0, sessionTimeoutMinutes: 0, session_ttl_hours: 48 }) }, good: { 'session.json': JSON.stringify({ auto_logoff: true, idle_timeout_minutes: 15, sessionTimeoutMinutes: 15, session_ttl_hours: 12 }) }, minHits: 4 },
  { ruleId: 'hipaa-164-312-b-phi-audit-controls-off', citation: '164.312(b)', bad: { 'audit.yaml': 'phi_audit_log: false\naudit_access: false\nlog_ephi_plaintext: true\n' }, good: { 'audit.yaml': 'phi_audit_log: true\naudit_access: true\nlog_ephi_plaintext: false\n' }, minHits: 3 },
  { ruleId: 'hipaa-164-312-c-phi-integrity-unverified', citation: '164.312(c)(1)', bad: { 'storage.ini': '[storage]\nephi_encrypted = false\nintegrity_checksums = false\nbackup_encrypted = false\n' }, good: { 'storage.ini': '[storage]\nephi_encrypted = true\nintegrity_checksums = true\nbackup_encrypted = true\n' }, minHits: 3 },
  { ruleId: 'hipaa-164-312-e-ephi-cleartext-transmission', citation: '164.312(e)(1)', bad: { 'net.json': JSON.stringify({ fhir_endpoint: 'http://fhir.clinic.invalid/r4', hl7_drop: 'ftp://hl7.clinic.invalid/in', tls_verify: false, rejectUnauthorized: false }) }, good: { 'net.json': JSON.stringify({ fhir_endpoint: 'https://fhir.clinic.invalid/r4', hl7_drop: 'sftp://hl7.clinic.invalid/in', tls_verify: true, rejectUnauthorized: true }) }, minHits: 4 },
];

describe('hipaa-safeguards-audit control pairs, matrix, honesty & Ed25519 DSSE', () => {
  it('passes hardened clinical policy with deterministic SHA-256 digest and 5 PASSED matrix rows', () => {
    const dir = plant({ 'config/hipaa.yaml': HARDENED_YAML });
    const a = auditHipaaSafeguards({ dir }); const b = auditHipaaSafeguards({ dir });
    assert.equal(a.verdict, 'PASSED'); assert.equal(a.exitCode, 0); assert.deepEqual(a.findings, []);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256);
    assert.match(a.evidenceDigestSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(a.safeguardsMatrix.map((m) => [m.citation, m.status, m.findingCount]), [
      ['164.312(a)(2)(i)', 'PASSED', 0], ['164.312(a)(2)(iii)', 'PASSED', 0],
      ['164.312(b)', 'PASSED', 0], ['164.312(c)(1)', 'PASSED', 0], ['164.312(e)(1)', 'PASSED', 0],
    ]);
  });

  it('enforces control pairs (positive firing + quiet control) for all 5 HIPAA §164.312 rules', () => {
    for (const pair of CONTROL_PAIRS) {
      const badRes = auditHipaaSafeguards({ dir: plant(pair.bad) });
      assert.equal(badRes.verdict, 'BLOCKED', `${pair.ruleId} must block`); assert.equal(badRes.exitCode, 1);
      const hits = badRes.findings.filter((f) => f.ruleId === pair.ruleId && f.citation === pair.citation);
      assert.ok(hits.length >= pair.minHits, `${pair.ruleId} expected >=${pair.minHits} hits, got ${hits.length}`);
      const row = badRes.safeguardsMatrix.find((m) => m.citation === pair.citation);
      assert.equal(row.status, 'BLOCKED'); assert.equal(row.findingCount, hits.length);
      const goodRes = auditHipaaSafeguards({ dir: plant(pair.good) });
      assert.equal(goodRes.verdict, 'PASSED', `${pair.ruleId} control must stay quiet`); assert.equal(goodRes.findings.length, 0);
    }
  });

  it('emits ADVISORY (exit 0) for sub-6-year audit retention and maps 164.312(b) to ADVISORY', () => {
    const res = auditHipaaSafeguards({ dir: plant({ 'audit.yaml': 'phi_audit_log: true\naudit_retention_days: 90\n' }) });
    assert.equal(res.verdict, 'ADVISORY'); assert.equal(res.exitCode, 0);
    assert.equal(res.safeguardsMatrix.find((m) => m.citation === '164.312(b)').status, 'ADVISORY');
    assert.equal(res.safeguardsMatrix.find((m) => m.citation === '164.312(e)(1)').status, 'PASSED');
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlinked file/dir, malformed JSON)', () => {
    const empty = auditHipaaSafeguards({ dir: plant({}) });
    assert.equal(empty.verdict, 'NOT CHECKED'); assert.equal(empty.exitCode, 2);
    assert.ok(empty.safeguardsMatrix.every((m) => m.status === 'NOT CHECKED'));
    const symFileDir = plant({ 'outside.txt': HARDENED_YAML });
    fs.symlinkSync(path.join(symFileDir, 'outside.txt'), path.join(symFileDir, 'hipaa.yaml'));
    const symFileRes = auditHipaaSafeguards({ dir: symFileDir });
    assert.equal(symFileRes.verdict, 'NOT CHECKED');
    assert.ok(symFileRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    const parent = plant({ 'real/hipaa.yaml': HARDENED_YAML });
    const symDirPath = path.join(parent, 'linked-dir');
    fs.symlinkSync(path.join(parent, 'real'), symDirPath);
    assert.equal(auditHipaaSafeguards({ dir: symDirPath }).verdict, 'NOT CHECKED');
    assert.equal(auditHipaaSafeguards({ dir: plant({ 'policy.json': '{bad-json' }) }).verdict, 'NOT CHECKED');
  });

  it('emits SARIF 2.1.0, Markdown matrix, and Ed25519 DSSE v1 with tamper & wrong-key rejection', () => {
    const kp = genKp(); const other = genKp();
    const report = auditHipaaSafeguards({ dir: plant(CONTROL_PAIRS[0].bad) });
    assert.equal(toSarif(report).version, '2.1.0');
    assert.match(renderMarkdown(report), /## Safeguards Matrix/);
    const env = signHipaaAuditReport(report, kp.privateKey);
    const ok = verifyHipaaAuditEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true); assert.equal(ok.statement.predicateType, HIPAA_SAFEGUARDS_PREDICATE_TYPE);
    assert.equal(ok.safeguardsMatrix.length, 5);
    assert.equal(verifyHipaaAuditEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('BLOCKED', 'PASSED')).toString('base64') };
    assert.equal(verifyHipaaAuditEnvelope(tampered, kp.publicKey).verified, false);
  });

  it('CLI enforces exit codes 0 / 1 / 2 and signs + verifies envelopes + SARIF', () => {
    const kp = genKp();
    const dir = plant({ 'hipaa.yaml': HARDENED_YAML, 'bad.yaml': 'shared_account: true\n', 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey });
    assert.equal(runCli(['--help']).status, 0); assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(dir, 'hipaa-audit.json'); const sarifPath = path.join(dir, 'hipaa-audit.sarif.json');
    assert.equal(runCli(['--file', path.join(dir, 'hipaa.yaml'), '--sign-key', path.join(dir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(dir, 'pub.pem'), '--json']).status, 0);
    const badEnvPath = path.join(dir, 'tampered.json');
    fs.writeFileSync(badEnvPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', badEnvPath, '--pubkey', path.join(dir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(dir, 'bad.yaml')]).status, 1);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
