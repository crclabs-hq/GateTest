'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');
const { trackPostureDrift, renderDriftMarkdown, signDriftReport, verifyDriftEnvelope } = require('../src/core/posture-drift-tracker');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-drift-tracker.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-drift-'); temps.push(d); return d; };
const snap = (generatedAt, findings) => ({ generatedAt, findings });
const runCli = (args) => { try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; } catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; } };

function signSnap(snapshot, kp) {
  const st = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'snapshot', digest: { sha256: crypto.createHash('sha256').update(canonicalJson(snapshot)).digest('hex') } }], predicateType: 'https://gatetest.io/attestation/posture-snapshot/v1', predicate: snapshot };
  const payloadBuf = Buffer.from(canonicalJson(st), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: kp.keyId, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64') }] };
}

describe('posture-drift-tracker 10 invariant tests', () => {
  it('1. verified remediation passes with deterministic SHA-256 evidence digest and Markdown digest', () => {
    const b = snap('2026-11-01T00:00:00Z', [{ ruleId: 'sec-sql-concat', file: 'src/db.js', line: 14, severity: 'BLOCKED', message: 'Concatenated query' }]);
    const c = snap('2026-11-05T00:00:00Z', []);
    const r1 = trackPostureDrift({ baseline: b, current: c, now: '2026-11-05T00:00:00Z' });
    const r2 = trackPostureDrift({ baseline: b, current: c, now: '2026-11-05T00:00:00Z' });
    assert.equal(r1.verdict, 'PASSED'); assert.equal(r1.exitCode, 0);
    assert.equal(r1.remediations[0].fingerprint, 'sec-sql-concat|src/db.js|14');
    assert.equal(r1.evidenceDigestSha256, r2.evidenceDigestSha256);
    assert.match(renderDriftMarkdown(r1), /Sovereign Posture Drift Digest: PASSED/);
  });

  it('2. new blocking finding produces BLOCKED drift-new-blocking-regression', () => {
    const r = trackPostureDrift({ baseline: snap('2026-11-01T00:00:00Z', []), current: snap('2026-11-02T00:00:00Z', [{ ruleId: 'sec-cmd-exec', file: 'src/run.js', line: 22, severity: 'BLOCKED', message: 'Unvalidated command' }]), now: '2026-11-02T00:00:00Z' });
    assert.equal(r.verdict, 'BLOCKED'); assert.equal(r.exitCode, 1); assert.equal(r.regressions[0].kind, 'new');
    assert.ok(r.findings.some((f) => f.ruleId === 'drift-new-blocking-regression'));
  });

  it('3. new advisory finding produces ADVISORY drift-new-advisory-regression with exit 0', () => {
    const r = trackPostureDrift({ baseline: snap('2026-11-01T00:00:00Z', []), current: snap('2026-11-02T00:00:00Z', [{ ruleId: 'sec-missing-csp', file: 'src/web.js', line: 8, severity: 'ADVISORY', message: 'Missing CSP' }]), now: '2026-11-02T00:00:00Z' });
    assert.equal(r.verdict, 'ADVISORY'); assert.equal(r.exitCode, 0);
    assert.ok(r.findings.some((f) => f.ruleId === 'drift-new-advisory-regression'));
  });

  it('4. severity escalation ADVISORY -> BLOCKED triggers BLOCKED regression', () => {
    const r = trackPostureDrift({ baseline: snap('2026-11-01T00:00:00Z', [{ ruleId: 'sec-weak-hash', file: 'src/auth.js', line: 41, severity: 'ADVISORY', message: 'Weak digest' }]), current: snap('2026-11-02T00:00:00Z', [{ ruleId: 'sec-weak-hash', file: 'src/auth.js', line: 41, severity: 'BLOCKED', message: 'Weak digest in token' }]), now: '2026-11-02T00:00:00Z' });
    assert.equal(r.verdict, 'BLOCKED'); assert.equal(r.regressions[0].kind, 'severity-escalation');
    assert.ok(r.findings.some((f) => f.ruleId === 'drift-new-blocking-regression'));
  });

  it('5. persistent blocker > 7d triggers drift-blocker-sla-breach vs quiet <= 7d control', () => {
    const f = { ruleId: 'sec-ssrf', file: 'src/fetch.js', line: 19, severity: 'BLOCKED', message: 'Open egress' };
    const quiet = trackPostureDrift({ baseline: snap('2026-11-01T00:00:00Z', [f]), current: snap('2026-11-08T00:00:00Z', [f]), now: '2026-11-08T00:00:00Z' });
    assert.equal(quiet.verdict, 'PASSED'); assert.equal(quiet.slaBreaches.length, 0);
    const breached = trackPostureDrift({ baseline: snap('2026-11-01T00:00:00Z', [f]), current: snap('2026-11-10T00:00:00Z', [f]), now: '2026-11-10T00:00:00Z' });
    assert.equal(breached.verdict, 'BLOCKED'); assert.ok(breached.findings.some((x) => x.ruleId === 'drift-blocker-sla-breach'));
  });

  it('6. persistent advisory > 30d triggers drift-advisory-sla-breach', () => {
    const f = { ruleId: 'sec-header', file: 'src/http.js', line: 5, severity: 'ADVISORY', message: 'Missing header' };
    const r = trackPostureDrift({ baseline: snap('2026-10-01T00:00:00Z', [f]), current: snap('2026-11-02T00:00:00Z', [f]), now: '2026-11-02T00:00:00Z' });
    assert.equal(r.verdict, 'ADVISORY'); assert.equal(r.slaBreaches[0].maxAgeDays, 30);
    assert.ok(r.findings.some((x) => x.ruleId === 'drift-advisory-sla-breach'));
  });

  it('7. --history-dir orders chronologically by generatedAt and skips excluded directories', () => {
    const dir = tmpDir();
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'ignored.json'), '{bad');
    fs.writeFileSync(path.join(dir, 'z-first.json'), JSON.stringify(snap('2026-11-01T00:00:00Z', [{ ruleId: 'sec-a', file: 'a.js', line: 1, severity: 'BLOCKED', message: 'a' }])));
    fs.writeFileSync(path.join(dir, 'a-second.json'), JSON.stringify(snap('2026-11-12T00:00:00Z', [{ ruleId: 'sec-a', file: 'a.js', line: 1, severity: 'BLOCKED', message: 'a' }])));
    const r = trackPostureDrift({ historyDir: dir, now: '2026-11-12T00:00:00Z' });
    assert.equal(r.baseline.name, 'z-first.json'); assert.equal(r.current.name, 'a-second.json');
    assert.ok(r.findings.some((f) => f.ruleId === 'drift-blocker-sla-breach'));
  });

  it('8. verifies Ed25519 DSSE snapshots and blocks tampered payload or wrong key', () => {
    const dir = tmpDir(); const kp = generateAttestationKeypair(); const other = generateAttestationKeypair();
    const env1 = signSnap(snap('2026-11-01T00:00:00Z', []), kp); const env2 = signSnap(snap('2026-11-02T00:00:00Z', []), kp);
    const [p1, p2] = ['s1.dsse.json', 's2.dsse.json'].map((f) => path.join(dir, f));
    fs.writeFileSync(p1, JSON.stringify(env1)); fs.writeFileSync(p2, JSON.stringify(env2));
    assert.equal(trackPostureDrift({ baseline: p1, current: p2, publicKeyPem: kp.publicKeyPem, now: '2026-11-02T00:00:00Z' }).verdict, 'PASSED');
    const wrong = trackPostureDrift({ baseline: p1, current: p2, publicKeyPem: other.publicKeyPem, now: '2026-11-02T00:00:00Z' });
    assert.equal(wrong.verdict, 'BLOCKED'); assert.ok(wrong.findings.some((f) => f.ruleId === 'drift-snapshot-signature-invalid'));
    const tampered = { ...env2, payload: Buffer.from(canonicalJson({ generatedAt: '2026-11-02T00:00:00Z', findings: [] })).toString('base64') };
    assert.ok(trackPostureDrift({ baseline: env1, current: tampered, publicKeyPem: kp.publicKeyPem, now: '2026-11-02T00:00:00Z' }).findings.some((f) => f.ruleId === 'drift-snapshot-signature-invalid'));
  });

  it('9. enforces four-state NOT CHECKED on <2 snapshots, missing file, and O_NOFOLLOW symlink refusal', () => {
    const dir = tmpDir(); const single = path.join(dir, 'one'); fs.mkdirSync(single);
    const onlyP = path.join(single, 'only.json'); fs.writeFileSync(onlyP, JSON.stringify(snap('2026-11-01T00:00:00Z', [])));
    assert.equal(trackPostureDrift({ historyDir: single }).verdict, 'NOT CHECKED');
    assert.equal(trackPostureDrift({ baseline: path.join(dir, 'missing.json'), current: onlyP }).exitCode, 2);
    const [symFile, symDir] = ['sym.json', 'sym-dir'].map((f) => path.join(dir, f));
    fs.symlinkSync(onlyP, symFile); fs.symlinkSync(single, symDir);
    assert.equal(trackPostureDrift({ baseline: symFile, current: onlyP }).exitCode, 2);
    assert.equal(trackPostureDrift({ historyDir: symDir }).verdict, 'NOT CHECKED');
  });

  it('10. master Ed25519 DSSE signing/verification round-trip and CLI exit codes 0 / 1 / 2', () => {
    const dir = tmpDir(); const kp = generateAttestationKeypair();
    const [bP, cP, pubP, privP, envP, mdP, symOut] = ['b.dsse.json', 'c.dsse.json', 'pub.pem', 'priv.pem', 'drift.dsse.json', 'drift.md', 'sym.out'].map((f) => path.join(dir, f));
    fs.writeFileSync(pubP, kp.publicKeyPem); fs.writeFileSync(privP, kp.privateKeyPem);
    fs.writeFileSync(bP, JSON.stringify(signSnap(snap('2026-11-01T00:00:00Z', [{ ruleId: 'sec-old', file: 'a.js', line: 2, severity: 'ADVISORY', message: 'old' }]), kp)));
    fs.writeFileSync(cP, JSON.stringify(signSnap(snap('2026-11-03T00:00:00Z', []), kp)));
    fs.symlinkSync(mdP, symOut);
    assert.equal(runCli(['--help']).status, 0);
    const ok = runCli(['--baseline', bP, '--current', cP, '--verify-pub', pubP, '--sign-key', privP, '--envelope-out', envP, '--out', mdP, '--md', '--now', '2026-11-03T00:00:00Z']);
    assert.equal(ok.status, 0, ok.stderr); assert.match(ok.stdout, /Sovereign Posture Drift Digest: PASSED/);
    assert.equal(runCli(['--verify-envelope', envP, '--verify-pub', pubP]).status, 0);
    const envObj = JSON.parse(fs.readFileSync(envP, 'utf8'));
    assert.equal(verifyDriftEnvelope(envObj, kp.publicKeyPem).verified, true);
    const tamperedP = path.join(dir, 'tampered.dsse.json');
    fs.writeFileSync(tamperedP, JSON.stringify({ ...envObj, payload: Buffer.from(canonicalJson({ ...verifyDriftEnvelope(envObj, kp.publicKeyPem).statement, predicate: { verdict: 'BLOCKED', evidenceDigestSha256: '0'.repeat(64) } })).toString('base64') }));
    assert.equal(runCli(['--verify-envelope', tamperedP, '--verify-pub', pubP]).status, 1);
    assert.equal(runCli(['--baseline', bP, '--current', cP, '--out', symOut]).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
    assert.equal(verifyDriftEnvelope(signDriftReport(trackPostureDrift({ baseline: bP, current: cP, publicKeyPem: kp.publicKeyPem, now: '2026-11-03T00:00:00Z' }), kp.privateKeyPem), kp.publicKeyPem).ok, true);
  });

  it('11. unrecognised snapshot shape is NOT CHECKED (never PASSED); results/runs shapes are really read; quiet control passes', () => {
    const good = snap('2026-11-01T00:00:00Z', []);
    for (const junk of [{ x: 1 }, {}, { generatedAt: '2026-11-05T00:00:00Z' }, { runs: [] }]) {
      const r = trackPostureDrift({ baseline: good, current: junk, now: '2026-11-05T00:00:00Z' });
      assert.equal(r.verdict, 'NOT CHECKED'); assert.equal(r.exitCode, 2);
      const r2 = trackPostureDrift({ baseline: junk, current: good, now: '2026-11-05T00:00:00Z' });
      assert.equal(r2.verdict, 'NOT CHECKED');
    }
    assert.equal(trackPostureDrift({ baseline: good, current: snap('2026-11-05T00:00:00Z', []), now: '2026-11-05T00:00:00Z' }).verdict, 'PASSED');
    const sarif = { generatedAt: '2026-11-05T00:00:00Z', runs: [{ results: [{ ruleId: 'r1', level: 'error', message: { text: 'm' }, locations: [{ physicalLocation: { artifactLocation: { uri: 'a.js' }, region: { startLine: 3 } } }] }] }] };
    const withRun = trackPostureDrift({ baseline: good, current: sarif, now: '2026-11-05T00:00:00Z' });
    assert.equal(withRun.verdict, 'BLOCKED');
    assert.equal(runCli(['--baseline', '/nonexistent-x.json', '--current', '/nonexistent-y.json']).status, 2);
  });
});
