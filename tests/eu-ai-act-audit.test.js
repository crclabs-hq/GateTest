'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { EU_AI_ACT_PREDICATE_TYPE, auditEuAiAct, toSarif, renderMarkdown, signEuAiActReport, verifyEuAiActEnvelope } = require('../src/core/eu-ai-act-audit');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-ai-act-audit.js');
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

  it('control pairs for Art. 9, 10, 12, 14 fire BLOCKED on violations and stay quiet on compliant controls', () => {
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
      assert.equal(r.verdict, 'BLOCKED', ruleId);
      assert.equal(r.exitCode, 1, ruleId);
      assert.ok(r.findings.some((f) => f.ruleId === ruleId && f.severity === 'BLOCKED'), ruleId);
      assert.equal(r.articlesMatrix.find((m) => m.article === article).status, 'BLOCKED', article);
    }
  });

  it('control pair for Art. 15 fires BLOCKED on high-risk missing robustness and ADVISORY on cybersecurity/non-high-risk', () => {
    const blk = auditEuAiAct({ dir: plant({ 'model-card.json': { ...COMPLIANT, robustness_evaluated: false } }) });
    assert.equal(blk.verdict, 'BLOCKED');
    assert.equal(blk.exitCode, 1);
    assert.equal(blk.findings[0].ruleId, 'ai-act-art15-robustness-eval-missing');
    assert.equal(blk.articlesMatrix.find((m) => m.article === 'Art.15').status, 'BLOCKED');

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
    assert.match(renderMarkdown(report), /EU AI Act \(EU 2024\/1689\) Technical Governance Audit: BLOCKED/);
    assert.match(renderMarkdown(report), /\| Art\.9 \|/);
    const env = signEuAiActReport(report, kp.privateKey);
    const ok = verifyEuAiActEnvelope(env, kp.publicKey);
    assert.equal(ok.verified, true);
    assert.equal(ok.statement.predicateType, EU_AI_ACT_PREDICATE_TYPE);
    assert.equal(verifyEuAiActEnvelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('BLOCKED', 'PASSED')).toString('base64') };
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
    assert.equal(runCli(['--file', path.join(dir, 'bad.json')]).status, 1);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });
});
