'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DISCLAIMER, HIPAA_SAFEGUARDS_PREDICATE_TYPE, auditHipaaSafeguards, toSarif, renderMarkdown, signHipaaAuditReport, verifyHipaaAuditEnvelope } = require('../src/core/hipaa-safeguards-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-hipaa-audit.js');
const roots = [];
const proven = (ruleId) => ({ rules: [{ ruleId, module: 'hipaaSafeguards', tp: 100, fp: 0, controlPairs: 1 }] });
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
  { ruleId: 'hipaa-164-312-a-shared-clinical-account', citation: '164.312(a)(2)(i)', bad: 'shared_account: true\nallowSharedLogin: true\nunique_user_id: false\n', good: 'shared_account: false\nallowSharedLogin: false\nunique_user_id: true\n', minHits: 3 },
  { ruleId: 'hipaa-164-312-a-2-ii-emergency-access-unlogged', citation: '164.312(a)(2)(ii)', bad: 'break_glass_audit: false\n', good: 'break_glass_audit: true\n', minHits: 1 },
  { ruleId: 'hipaa-164-312-a-auto-logoff-disabled', citation: '164.312(a)(2)(iii)', bad: 'auto_logoff: false\nidle_timeout_minutes: 0\nsession_ttl_hours: 48\n', good: 'auto_logoff: true\nidle_timeout_minutes: 15\nsession_ttl_hours: 8\n', minHits: 3 },
  { ruleId: 'hipaa-164-312-a-2-iv-ephi-encryption-off', citation: '164.312(a)(2)(iv)', bad: 'ephi_encrypted: false\nbackup_encrypted: false\n', good: 'ephi_encrypted: true\nbackup_encrypted: true\n', minHits: 2 },
  { ruleId: 'hipaa-164-312-b-phi-audit-controls-off', citation: '164.312(b)', bad: 'phi_audit_log: false\naudit_access: false\nlog_ephi_plaintext: true\n', good: 'phi_audit_log: true\naudit_access: true\nlog_ephi_plaintext: false\n', minHits: 3 },
  { ruleId: 'hipaa-164-312-c-phi-integrity-unverified', citation: '164.312(c)(1)', bad: 'integrity_checksums: false\nphi_integrity_check: false\n', good: 'integrity_checksums: true\nphi_integrity_check: true\n', minHits: 2 },
  { ruleId: 'hipaa-164-312-e-ephi-cleartext-transmission', citation: '164.312(e)(1)', bad: 'fhir_endpoint: "http://fhir.clinic.invalid/r4"\nhl7_drop: "ftp://hl7.clinic.invalid/in"\ntls_verify: false\n', good: 'fhir_endpoint: "https://fhir.clinic.invalid/r4"\ntls_verify: true\n', minHits: 3 },
];
const row = (rep, citation) => rep.safeguardsMatrix.find((m) => m.citation === citation);

describe('hipaa-safeguards-audit control pairs, matrix, honesty & Ed25519 DSSE', () => {
  it('passes a hardened clinical policy only because every safeguard has file:line evidence', () => {
    const dir = plant({ 'config/hipaa.yaml': HARDENED_YAML });
    const a = auditHipaaSafeguards({ dir }); const b = auditHipaaSafeguards({ dir });
    assert.equal(a.verdict, 'PASSED'); assert.equal(a.exitCode, 0); assert.deepEqual(a.findings, []);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256);
    assert.deepEqual(a.safeguardsMatrix.map((m) => [m.citation, m.status, m.findingCount]), [
      ['164.312(a)(2)(i)', 'PASSED', 0], ['164.312(a)(2)(ii)', 'PASSED', 0], ['164.312(a)(2)(iii)', 'PASSED', 0], ['164.312(a)(2)(iv)', 'PASSED', 0],
      ['164.312(b)', 'PASSED', 0], ['164.312(c)(1)', 'PASSED', 0], ['164.312(e)(1)', 'PASSED', 0],
    ]);
    assert.ok(a.safeguardsMatrix.every((m) => /^config\/hipaa\.yaml:\d+$/.test(m.evidenceAt) && m.evidenceCount >= 1));
  });

  it('control pair per safeguard: bad config is ADVISORY (BLOCKED only with proven standing); the good control is quiet and PASSED for that safeguard', () => {
    for (const pair of CONTROL_PAIRS) {
      const badRes = auditHipaaSafeguards({ dir: plant({ 'c.yaml': pair.bad }) });
      assert.equal(badRes.verdict, 'ADVISORY', pair.ruleId); assert.equal(badRes.exitCode, 0);
      const hits = badRes.findings.filter((f) => f.ruleId === pair.ruleId && f.citation === pair.citation);
      assert.ok(hits.length >= pair.minHits && hits.every((f) => f.severity === 'ADVISORY'), `${pair.ruleId} hits ${hits.length}`);
      assert.equal(row(badRes, pair.citation).status, 'ADVISORY');
      const blocked = auditHipaaSafeguards({ dir: plant({ 'c.yaml': pair.bad }), ledger: proven(pair.ruleId) });
      assert.equal(blocked.verdict, 'BLOCKED', pair.ruleId); assert.equal(blocked.exitCode, 1);
      const goodRes = auditHipaaSafeguards({ dir: plant({ 'c.yaml': pair.good }) });
      assert.equal(goodRes.findings.length, 0, `${pair.ruleId} control must stay quiet`);
      assert.equal(row(goodRes, pair.citation).status, 'PASSED');
      assert.notEqual(goodRes.verdict, 'PASSED'); assert.ok(goodRes.partial);
    }
  });

  it('citations: encryption at rest is 164.312(a)(2)(iv), integrity is (c)(1), emergency access is (a)(2)(ii); no invented numeric HIPAA limits', () => {
    const rep = auditHipaaSafeguards({ dir: plant({ 'c.yaml': 'ephi_encrypted: false\nsession_ttl_hours: 48\naudit_retention_days: 90\n' }) });
    assert.equal(rep.findings.find((f) => f.setting === 'ephi_encrypted').citation, '164.312(a)(2)(iv)');
    assert.ok(!rep.safeguardsMatrix.some((m) => /Integrity & ePHI Encryption/.test(m.safeguard)));
    assert.equal(rep.findings.some((f) => /24-hour HIPAA ceiling|6-year HIPAA baseline/.test(f.message)), false);
    assert.ok(rep.findings.filter((f) => /heuristic/.test(f.message)).length >= 2);
  });

  it('evidence gate: no HIPAA keys is NOT CHECKED, partial coverage is ADVISORY, evidence counts items not files', () => {
    const none = auditHipaaSafeguards({ dir: plant({ 'a.yaml': 'name: x\n', 'b.json': '{"a":1}', 'c.toml': 'x = 1\n' }) });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.equal(none.exitCode, 2);
    assert.ok(none.safeguardsMatrix.every((m) => m.status === 'NOT CHECKED' && m.evidenceCount === 0 && /no evidence for this control found in the files read/.test(m.reason)));
    const one = auditHipaaSafeguards({ dir: plant({ 'a.yaml': 'tls_verify: true\n', 'b.yaml': 'x: 1\n', 'c.yaml': 'y: 2\n' }) });
    assert.equal(row(one, '164.312(e)(1)').evidenceCount, 1); assert.equal(row(one, '164.312(e)(1)').evidenceAt, 'a.yaml:1');
    assert.equal(one.verdict, 'ADVISORY'); assert.match(one.markdown, /PARTIAL/);
  });

  it('JSONC is read; a broken file is NOT CHECKED for that file only', () => {
    const rep = auditHipaaSafeguards({ dir: plant({ 'tsconfig.json': '// c\n{ /* x */ "tls_verify": true, }\n', 'broken.json': '{ nope' }) });
    assert.deepEqual(rep.notChecked.map((n) => n.path), ['broken.json']);
    assert.equal(row(rep, '164.312(e)(1)').status, 'PASSED'); assert.equal(rep.verdict, 'ADVISORY');
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlinked file/dir, malformed JSON)', () => {
    const empty = auditHipaaSafeguards({ dir: plant({}) });
    assert.equal(empty.verdict, 'NOT CHECKED'); assert.equal(empty.exitCode, 2);
    assert.ok(empty.safeguardsMatrix.every((m) => m.status === 'NOT CHECKED'));
    const symFileDir = plant({ 'outside.txt': HARDENED_YAML });
    fs.symlinkSync(path.join(symFileDir, 'outside.txt'), path.join(symFileDir, 'hipaa.yaml'));
    const symFileRes = auditHipaaSafeguards({ dir: symFileDir });
    assert.equal(symFileRes.verdict, 'NOT CHECKED'); assert.ok(symFileRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    const parent = plant({ 'real/hipaa.yaml': HARDENED_YAML });
    const symDirPath = path.join(parent, 'linked-dir');
    fs.symlinkSync(path.join(parent, 'real'), symDirPath);
    assert.equal(auditHipaaSafeguards({ dir: symDirPath }).verdict, 'NOT CHECKED');
    assert.equal(auditHipaaSafeguards({ dir: plant({ 'policy.json': '{bad-json' }) }).verdict, 'NOT CHECKED');
  });

  it('not an attestation: disclaimer in markdown, JSON, SARIF, DSSE and --help; SARIF + Ed25519 DSSE tamper and wrong-key rejection', () => {
    const kp = genKp(); const other = genKp();
    const report = auditHipaaSafeguards({ dir: plant({ 'hipaa.yaml': HARDENED_YAML }), privateKeyPem: kp.privateKey });
    assert.ok(HIPAA_SAFEGUARDS_PREDICATE_TYPE.includes('/technical-evidence/') && !/attest/i.test(HIPAA_SAFEGUARDS_PREDICATE_TYPE));
    assert.equal(report.disclaimer, DISCLAIMER); assert.ok(report.markdown.includes(DISCLAIMER));
    assert.equal(toSarif(report).version, '2.1.0'); assert.equal(toSarif(report).runs[0].properties.disclaimer, DISCLAIMER);
    assert.match(renderMarkdown(report), /## Safeguards Matrix/);
    assert.ok(runCli(['--help']).stdout.includes(DISCLAIMER));
    const env = report.dsse;
    const ok = verifyHipaaAuditEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true); assert.equal(ok.statement.predicateType, HIPAA_SAFEGUARDS_PREDICATE_TYPE); assert.equal(ok.statement.predicate.disclaimer, DISCLAIMER);
    assert.equal(verifyHipaaAuditEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('PASSED', 'BLOCKED')).toString('base64') };
    assert.equal(verifyHipaaAuditEnvelope(tampered, kp.publicKey).verified, false);
    assert.ok(!/attest|Type II|conformity/i.test(report.markdown.replace(DISCLAIMER, '')));
  });

  it('CLI enforces exit codes 0 / 2 and signs + verifies envelopes + SARIF', () => {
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
    assert.equal(runCli(['--file', path.join(dir, 'bad.yaml')]).status, 0);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
