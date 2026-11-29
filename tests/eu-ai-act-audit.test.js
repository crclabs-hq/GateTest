'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, dssePae } = require('../src/core/merge-attestation');
const { canonicalJson } = require('../src/core/report-provenance');
const { SELF_DECLARED_NOTE, MANIFEST_SCHEMA_HELP, DISCLAIMER, MANIFEST_NAME_LIST, EU_AI_ACT_PREDICATE_TYPE, auditEuAiAct, toSarif, renderMarkdown, signEuAiActReport, verifyEuAiActEnvelope } = require('../src/core/eu-ai-act-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-ai-act-audit.js');
const proven = (ruleId) => ({ rules: [{ ruleId, module: 'euAiAct', tp: 100, fp: 0, controlPairs: 1 }] });
const roots = [];
function plant(files) {
  const dir = makeTempDir('gt-ai-act-');
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2), 'utf8');
  }
  return dir;
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const COMPLIANT = {
  system_id: 'local-classifier-v1', model_name: 'internal-scoring-engine', risk_tier: 'high',
  risk_management_enabled: true, risk_register_ref: 'docs/risk-register.md',
  dataset_provenance: true, bias_evaluation_completed: true, automatic_logging: true,
  log_retention_days: 365, human_oversight_enabled: true, stop_button_supported: true,
  robustness_evaluated: true, cybersecurity_hardened: true,
};

describe('eu-ai-act-audit control pairs (Art. 9-15)', () => {
  it('passes compliant high-risk manifest with deterministic SHA-256 and full articlesMatrix', () => {
    const dir = plant({ 'docs/ai-system.json': COMPLIANT, 'node_modules/ignored/model-card.json': { risk_tier: 'high', risk_management_enabled: false } });
    const a = auditEuAiAct({ dir });
    const b = auditEuAiAct({ dir });
    assert.equal(a.verdict, 'PASSED');
    assert.equal(a.exitCode, 0);
    assert.deepEqual(a.findings, []);
    assert.equal(a.inspectedFiles.length, 1);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256);
    assert.match(a.evidenceDigestSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(a.articlesMatrix.map((m) => [m.article, m.status, m.findings]), [
      ['Art.9', 'PASSED', 0], ['Art.10', 'PASSED', 0], ['Art.12', 'PASSED', 0], ['Art.14', 'PASSED', 0], ['Art.15', 'PASSED', 0],
    ]);
  });

  it('control pairs for Art. 9, 10, 12, 14 fire as ADVISORY (BLOCKED only with proven standing) and stay quiet on compliant controls', () => {
    const cases = [
      ['ai-act-art9-risk-management-missing', 'Art.9', { ...COMPLIANT, risk_management_enabled: false }],
      ['ai-act-art9-risk-management-missing', 'Art.9', { ...COMPLIANT, risk_tier: 'high-risk', risk_register_ref: '' }],
      ['ai-act-art10-dataset-lineage-missing', 'Art.10', { ...COMPLIANT, dataset_provenance: false }],
      ['ai-act-art10-dataset-lineage-missing', 'Art.10', { ...COMPLIANT, bias_evaluation_completed: false }],
      ['ai-act-art12-decision-logging-disabled', 'Art.12', { ...COMPLIANT, automatic_logging: false }],
      ['ai-act-art12-decision-logging-disabled', 'Art.12', { ...COMPLIANT, log_retention_days: 90 }],
      ['ai-act-art14-human-oversight-absent', 'Art.14', { ...COMPLIANT, human_oversight_enabled: false }],
      ['ai-act-art14-human-oversight-absent', 'Art.14', { ...COMPLIANT, stop_button_supported: false }],
    ];
    for (const [ruleId, article, manifest] of cases) {
      const r = auditEuAiAct({ dir: plant({ 'ai-governance.json': manifest }) });
      assert.equal(r.verdict, 'ADVISORY', ruleId);
      assert.equal(r.exitCode, 0, ruleId);
      assert.ok(r.findings.some((f) => f.ruleId === ruleId && f.severity === 'ADVISORY'), ruleId);
      assert.equal(r.articlesMatrix.find((m) => m.article === article).status, 'ADVISORY', article);
      const b = auditEuAiAct({ dir: plant({ 'ai-governance.json': manifest }), ledger: proven(ruleId) });
      assert.equal(b.verdict, 'BLOCKED', ruleId); assert.equal(b.exitCode, 1, ruleId);
    }
  });

  it('control pair for Art. 15 fires ADVISORY on high-risk missing robustness and ADVISORY on cybersecurity/non-high-risk', () => {
    const blk = auditEuAiAct({ dir: plant({ 'model-card.json': { ...COMPLIANT, robustness_evaluated: false } }) });
    assert.equal(blk.verdict, 'ADVISORY');
    assert.equal(blk.exitCode, 0);
    assert.equal(blk.findings[0].ruleId, 'ai-act-art15-robustness-eval-missing');
    assert.equal(blk.articlesMatrix.find((m) => m.article === 'Art.15').status, 'ADVISORY');

    const advHigh = auditEuAiAct({ dir: plant({ 'ai-system.json': { ...COMPLIANT, cybersecurity_hardened: false } }) });
    assert.equal(advHigh.verdict, 'ADVISORY');
    assert.equal(advHigh.exitCode, 0);
    assert.equal(advHigh.articlesMatrix.find((m) => m.article === 'Art.15').status, 'ADVISORY');

    const advLimited = auditEuAiAct({ dir: plant({ 'ai-system.json': { ...COMPLIANT, system_id: 'sovereign-model', risk_tier: 'limited', robustness_evaluated: false } }) });
    assert.equal(advLimited.verdict, 'ADVISORY');
    assert.equal(advLimited.exitCode, 0);
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlinked file/dir, invalid JSON)', () => {
    const empty = auditEuAiAct({ dir: plant({}) });
    assert.equal(empty.verdict, 'NOT CHECKED');
    assert.equal(empty.exitCode, 2);
    assert.ok(empty.articlesMatrix.every((m) => m.status === 'NOT CHECKED'));

    const symDir = plant({ 'outside.json': COMPLIANT });
    fs.symlinkSync(path.join(symDir, 'outside.json'), path.join(symDir, 'ai-system.json'));
    const symFileRes = auditEuAiAct({ dir: symDir });
    assert.equal(symFileRes.verdict, 'NOT CHECKED');
    assert.ok(symFileRes.notChecked.some((n) => n.reason === 'symlink-refused'));

    const linkDir = path.join(plant({}), 'linked-root');
    fs.symlinkSync(plant({ 'ai-system.json': COMPLIANT }), linkDir);
    assert.equal(auditEuAiAct({ dir: linkDir }).verdict, 'NOT CHECKED');
    assert.equal(auditEuAiAct({ dir: plant({ 'ai-system.json': '{broken-json' }) }).verdict, 'NOT CHECKED');
  });

  it('emits SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 with tamper & wrong-key rejection', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const report = auditEuAiAct({ dir: plant({ 'ai-system.json': { ...COMPLIANT, risk_management_enabled: false, automatic_logging: false } }) });
    const sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, 2);
    assert.match(renderMarkdown(report), /EU AI Act \(EU 2024\/1689\) Technical Evidence Report: ADVISORY/);
    assert.match(renderMarkdown(report), /\| Art\.9 \|/);
    const env = signEuAiActReport(report, kp.privateKey);
    const ok = verifyEuAiActEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.statement.predicateType, EU_AI_ACT_PREDICATE_TYPE);
    assert.equal(verifyEuAiActEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('ADVISORY', 'PASSED')).toString('base64') };
    assert.equal(verifyEuAiActEnvelope(tampered, kp.publicKey).verified, false);
  });

  it('CLI enforces exit codes 0 / 1 / 2 and signs + verifies DSSE envelopes + SARIF', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const dir = plant({ 'docs/ai-system.json': COMPLIANT, 'bad.json': { ...COMPLIANT, human_oversight_enabled: false }, 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey });
    assert.equal(runCli(['--help']).status, 0);
    assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(dir, 'audit.json');
    const sarifPath = path.join(dir, 'audit.sarif.json');
    assert.equal(runCli(['--file', path.join(dir, 'docs/ai-system.json'), '--sign-key', path.join(dir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(dir, 'pub.pem'), '--json']).status, 0);
    const tamperedPath = path.join(dir, 'tampered.json');
    fs.writeFileSync(tamperedPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', tamperedPath, '--pubkey', path.join(dir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(dir, 'bad.json')]).status, 0);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });

  it('evidence gate: PASSED only with file:line evidence per article; a non-high-risk manifest with no keys never PASSES', () => {
    const full = auditEuAiAct({ dir: plant({ 'ai-system.json': COMPLIANT }) });
    assert.equal(full.verdict, 'PASSED');
    assert.ok(full.articlesMatrix.every((a) => a.status === 'PASSED' && a.evidenceCount >= 1 && /^ai-system\.json:\d+$/.test(a.evidenceAt)));
    const part = auditEuAiAct({ dir: plant({ 'ai-system.json': { system_id: 'x', risk_tier: 'minimal', automatic_logging: true, log_retention_days: 365 } }) });
    assert.equal(part.verdict, 'ADVISORY'); assert.ok(part.partial);
    assert.equal(part.articlesMatrix.find((a) => a.article === 'Art.12').status, 'PASSED');
    assert.equal(part.articlesMatrix.find((a) => a.article === 'Art.9').status, 'NOT CHECKED');
    const bare = auditEuAiAct({ dir: plant({ 'ai-system.json': { system_id: 'x', risk_tier: 'minimal' } }) });
    assert.equal(bare.verdict, 'NOT CHECKED'); assert.equal(bare.exitCode, 2); assert.ok(bare.notChecked.length > 0);
  });

  it('no manifest: NOT CHECKED naming the files looked for; JSONC read; broken JSON NOT CHECKED for that file only; --help documents the schema', () => {
    const none = auditEuAiAct({ dir: plant({}) });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.ok(none.notChecked.length > 0);
    for (const n of MANIFEST_NAME_LIST) assert.ok(none.notChecked[0].reason.includes(n));
    const rep = auditEuAiAct({ dir: plant({ 'ai-system.json': '// c\n{ "automatic_logging": true, "log_retention_days": 365, }\n', 'model-card.json': '{ nope' }) });
    assert.deepEqual(rep.notChecked.map((n) => n.path), ['model-card.json']);
    assert.equal(rep.articlesMatrix.find((a) => a.article === 'Art.12').status, 'PASSED');
    assert.match(runCli(['--help']).stdout, /Manifest schema/);
  });

  it('not an attestation: disclaimer in markdown, JSON, SARIF, DSSE and --help; predicate type is technical-evidence', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const rep = auditEuAiAct({ dir: plant({ 'ai-system.json': COMPLIANT }), privateKeyPem: kp.privateKey });
    assert.ok(EU_AI_ACT_PREDICATE_TYPE.includes('/technical-evidence/') && !/attest/i.test(EU_AI_ACT_PREDICATE_TYPE));
    assert.equal(rep.disclaimer, DISCLAIMER); assert.ok(rep.markdown.includes(DISCLAIMER));
    assert.equal(toSarif(rep).runs[0].properties.disclaimer, DISCLAIMER);
    assert.equal(JSON.parse(Buffer.from(rep.dsse.payload, 'base64').toString('utf8')).predicate.disclaimer, DISCLAIMER);
    assert.ok(runCli(['--help']).stdout.includes(DISCLAIMER));
    assert.ok(!/attest|Type II|conformity/i.test(rep.markdown.replace(DISCLAIMER, '')));
  });

  it('an absent key is NOT CHECKED, not ADVISORY (reviewer case: high-risk with 30-day logs and oversight false)', () => {
    const rep = auditEuAiAct({ dir: plant({ 'ai-system.json': { risk_tier: 'high', automatic_logging: true, log_retention_days: 30, human_oversight_enabled: false } }) });
    const by = (a) => rep.articlesMatrix.find((m) => m.article === a).status;
    assert.equal(by('Art.12'), 'ADVISORY'); assert.equal(by('Art.14'), 'ADVISORY');
    for (const a of ['Art.9', 'Art.10', 'Art.15']) assert.equal(by(a), 'NOT CHECKED', a);
    assert.equal(rep.findings.length, 2);
    const bare = auditEuAiAct({ dir: plant({ 'ai-system.json': { system_id: 'x', risk_tier: 'high' } }) });
    assert.equal(bare.verdict, 'NOT CHECKED'); assert.equal(bare.findings.length, 0);
  });

  it('self-declared note is in help, markdown, JSON and DSSE when a manifest was read; the six-month rule carries its qualifier', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const rep = auditEuAiAct({ dir: plant({ 'ai-system.json': COMPLIANT }), privateKeyPem: kp.privateKey });
    assert.equal(rep.selfDeclaredNote, SELF_DECLARED_NOTE); assert.ok(rep.markdown.includes(SELF_DECLARED_NOTE));
    assert.ok(MANIFEST_SCHEMA_HELP.includes(SELF_DECLARED_NOTE) && !/proves/.test(MANIFEST_SCHEMA_HELP));
    assert.match(MANIFEST_SCHEMA_HELP, /unless Union or national law provides otherwise/);
    assert.equal(JSON.parse(Buffer.from(rep.dsse.payload, 'base64').toString('utf8')).predicate.selfDeclaredNote, SELF_DECLARED_NOTE);
    const low = auditEuAiAct({ dir: plant({ 'ai-system.json': { log_retention_days: 30 } }) });
    assert.match(low.findings[0].message, /unless Union or national law provides otherwise/);
    assert.ok(!auditEuAiAct({ dir: plant({}) }).markdown.includes(SELF_DECLARED_NOTE));
  });

  it('the verifier rejects a correctly signed predicate that lacks the disclaimer', () => {
    const kp = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const env = auditEuAiAct({ dir: plant({ 'ai-system.json': COMPLIANT }), privateKeyPem: kp.privateKey }).dsse;
    assert.equal(verifyEuAiActEnvelope(env, kp.publicKey).verified, true);
    const stmt = JSON.parse(Buffer.from(env.payload, 'base64').toString('utf8')); delete stmt.predicate.disclaimer;
    const payload = Buffer.from(canonicalJson(stmt), 'utf8');
    const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payload), crypto.createPrivateKey(kp.privateKey)).toString('base64');
    const res = verifyEuAiActEnvelope({ payloadType: DSSE_PAYLOAD_TYPE, payload: payload.toString('base64'), signatures: [{ keyid: env.signatures[0].keyid, sig }] }, kp.publicKey);
    assert.equal(res.verified, false); assert.match(res.reason, /disclaimer/);
  });
});
