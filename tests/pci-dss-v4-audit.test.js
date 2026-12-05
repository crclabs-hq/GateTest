'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DISCLAIMER, PCI_DSS_V4_PREDICATE_TYPE, auditPciDssV4, toSarif, renderMarkdown, signPciDssV4Report, verifyPciDssV4Envelope } = require('../src/core/pci-dss-v4-audit');

const proven = (ruleId) => ({ rules: [{ ruleId, module: 'pciDssV4', tp: 100, fp: 0, controlPairs: 1 }] });
const CLI = path.join(__dirname, '..', 'bin', 'gatetest-pci-v4-audit.js');
const roots = [];
function plant(files) {
  const dir = makeTempDir('gt-pci-v4-');
  roots.push(dir);
  for (const [rel, body] of Object.entries(files)) { const full = path.join(dir, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, body, 'utf8'); }
  return dir;
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}
const genKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const HARDENED_JSON = JSON.stringify({
  payment: { store_cvv: false, persist_track_data: false, retain_pin_block: false, saveCvv: false },
  transport: { min_tls: '1.3', pan_cleartext_transit: false, cde_tls_enabled: true },
  checkout: { payment_script_sri: true, checkout_csp_enforced: true, req_6_4_3_inventory: true },
  access: { cde_mfa_required: true, allow_default_passwords: false, shared_cde_credentials: false },
  audit: { audit_log_immutable: true, audit_retention_days: 365, log_tamper_detection: true },
}, null, 2);

const HARDENED_YAML = [
  '# PCI DSS v4.0.1 hardened payment controls; commented store_cvv: true stays quiet',
  'store_cvv: false', 'min_tls: "1.2"', 'cde_tls_enabled: true', 'payment_script_sri: true', 'checkout_csp_enforced: true',
  'req_6_4_3_inventory: true', 'cde_mfa_required: true', 'allow_default_passwords: false', 'shared_cde_credentials: false',
  'audit_log_immutable: true', 'audit_retention_days: 400', 'log_tamper_detection: true',
].join('\n');

const VULNERABLE_ALL = JSON.stringify({
  payment: { store_cvv: true, persist_track_data: true, retain_pin_block: true, saveCvv: true },
  transport: { min_tls: '1.0', pan_cleartext_transit: true, cde_tls_enabled: false },
  checkout: { payment_script_sri: false, checkout_csp_enforced: false, req_6_4_3_inventory: false },
  access: { cde_mfa_required: false, allow_default_passwords: true, shared_cde_credentials: true },
  audit: { audit_log_immutable: false, audit_retention_days: 90, log_tamper_detection: false },
}, null, 2);

describe('pci-dss-v4-audit control pairs, pciRequirements[], honesty & DSSE v1', () => {
  it('passes hardened PCI DSS v4.0.1 JSON + YAML configs with deterministic SHA-256 and 5 PASSED requirements', () => {
    const dir = plant({ 'config/cde.json': HARDENED_JSON, 'config/cde.yaml': HARDENED_YAML });
    const a = auditPciDssV4({ dir }); const b = auditPciDssV4({ dir });
    assert.equal(a.verdict, 'PASSED'); assert.equal(a.exitCode, 0); assert.deepEqual(a.findings, []);
    assert.equal(a.evidenceDigestSha256, b.evidenceDigestSha256); assert.equal(a.reportDigestSha256, b.reportDigestSha256);
    assert.match(a.evidenceDigestSha256, /^[0-9a-f]{64}$/);
    assert.deepEqual(a.pciRequirements.map((r) => [r.requirement, r.status, r.findingCount]), [
      ['Req.3', 'PASSED', 0], ['Req.4', 'PASSED', 0], ['Req.6.4.3', 'PASSED', 0], ['Req.8', 'PASSED', 0], ['Req.10', 'PASSED', 0],
    ]);
  });

  it('control pair per rule: each violation is ADVISORY without proven standing (BLOCKED with it) and the hardened control reads PASSED for that requirement only', () => {
    const cases = [
      { req: 'Req.3', rule: 'pci-req-3-sad-stored-post-auth', bad: 'const cfg = { saveCvv: true, persist_track_data: true, retain_pin_block: true };', good: 'const cfg = { saveCvv: false, persist_track_data: false, retain_pin_block: false };', file: 'checkout.js' },
      { req: 'Req.4', rule: 'pci-req-4-weak-cde-transport', bad: 'min_tls: "1.1"\npan_cleartext_transit: true\ncde_tls_enabled: false\n', good: 'min_tls: "1.2"\npan_cleartext_transit: false\ncde_tls_enabled: true\n', file: 'tls.yaml' },
      { req: 'Req.6.4.3', rule: 'pci-req-6-4-3-unverified-payment-script', bad: JSON.stringify({ payment_script_sri: false, checkout_csp_enforced: false, req_6_4_3_inventory: false }), good: JSON.stringify({ payment_script_sri: true, checkout_csp_enforced: true, req_6_4_3_inventory: true }), file: 'checkout.json' },
      { req: 'Req.8', rule: 'pci-req-8-cde-mfa-disabled', bad: 'cde_mfa_required = false\nallow_default_passwords = true\nshared_cde_credentials = true\n', good: 'cde_mfa_required = true\nallow_default_passwords = false\nshared_cde_credentials = false\n', file: 'access.toml' },
      { req: 'Req.10', rule: 'pci-req-10-audit-log-tamper-unprotected', bad: 'audit_log_immutable: false\naudit_retention_days: 180\nlog_tamper_detection: false\n', good: 'audit_log_immutable: true\naudit_retention_days: 365\nlog_tamper_detection: true\n', file: 'logging.yaml' },
    ];
    for (const c of cases) {
      const badRes = auditPciDssV4({ dir: plant({ [c.file]: c.bad }) });
      assert.equal(badRes.verdict, 'ADVISORY', c.rule); assert.equal(badRes.exitCode, 0, c.rule);
      assert.ok(badRes.findings.some((f) => f.ruleId === c.rule && f.requirement === c.req && f.severity === 'ADVISORY'), c.rule);
      const reqRow = badRes.pciRequirements.find((r) => r.requirement === c.req);
      assert.equal(reqRow.status, 'ADVISORY', c.req); assert.equal(reqRow.findingCount, 3, c.req);
      const blocked = auditPciDssV4({ dir: plant({ [c.file]: c.bad }), ledger: proven(c.rule) });
      assert.equal(blocked.verdict, 'BLOCKED', c.rule); assert.equal(blocked.exitCode, 1, c.rule);
      const goodRes = auditPciDssV4({ dir: plant({ [c.file]: c.good }) });
      assert.equal(goodRes.verdict, 'ADVISORY', `partial control ${c.rule}`); assert.ok(goodRes.partial); assert.equal(goodRes.exitCode, 0, `control ${c.rule}`); assert.deepEqual(goodRes.findings, []);
      assert.equal(goodRes.pciRequirements.find((r) => r.requirement === c.req).status, 'PASSED', `control ${c.req}`);
    }
  });

  it('enforces four-state honesty (NOT CHECKED on empty dir, symlinked file, symlinked root dir, malformed JSON)', () => {
    const empty = auditPciDssV4({ dir: plant({}) });
    assert.equal(empty.verdict, 'NOT CHECKED'); assert.equal(empty.exitCode, 2);
    assert.ok(empty.pciRequirements.every((r) => r.status === 'NOT CHECKED'));
    const symFileDir = plant({ 'outside.txt': HARDENED_JSON });
    fs.symlinkSync(path.join(symFileDir, 'outside.txt'), path.join(symFileDir, 'cde.json'));
    const symFileRes = auditPciDssV4({ dir: symFileDir });
    assert.equal(symFileRes.verdict, 'NOT CHECKED'); assert.ok(symFileRes.notChecked.some((n) => n.reason === 'symlink-refused'));
    const realDir = plant({ 'cde.json': HARDENED_JSON });
    const symParent = makeTempDir('gt-pci-symroot-'); roots.push(symParent);
    const symRoot = path.join(symParent, 'linked-cde'); fs.symlinkSync(realDir, symRoot);
    assert.equal(auditPciDssV4({ dir: symRoot }).verdict, 'NOT CHECKED');
    assert.equal(auditPciDssV4({ dir: plant({ 'bad.json': '{not-json' }) }).verdict, 'NOT CHECKED');
    const mixed = auditPciDssV4({ dir: plant({ 'cde.json': HARDENED_JSON, 'bad.json': '{not-json' }) });
    assert.equal(mixed.verdict, 'ADVISORY'); assert.deepEqual(mixed.notChecked.map((n) => n.path), ['bad.json']);
  });

  it('emits SARIF 2.1.0, Markdown, and Ed25519 DSSE v1 with tamper & wrong-key rejection', () => {
    const kp = genKeypair(); const other = genKeypair();
    const report = auditPciDssV4({ dir: plant({ 'cde.json': VULNERABLE_ALL }) });
    assert.equal(report.verdict, 'ADVISORY');
    assert.ok(report.pciRequirements.every((r) => r.status === 'ADVISORY' && r.findingCount > 0));
    const sarif = toSarif(report);
    assert.equal(sarif.version, '2.1.0'); assert.equal(sarif.runs[0].results.length, report.findings.length);
    assert.match(renderMarkdown(report), /# PCI DSS v4\.0\.1 Technical Evidence Report: ADVISORY/);
    const env = signPciDssV4Report(report, kp.privateKey);
    const ok = verifyPciDssV4Envelope(env, kp.publicKey);
    assert.equal(ok.verified, true); assert.equal(ok.statement.predicateType, PCI_DSS_V4_PREDICATE_TYPE); assert.equal(ok.pciRequirements.length, 5);
    assert.equal(verifyPciDssV4Envelope(env, other.publicKey).verified, false);
    const tampered = { ...env, payload: Buffer.from(Buffer.from(env.payload, 'base64').toString('utf8').replace('ADVISORY', 'PASSED')).toString('base64') };
    assert.equal(verifyPciDssV4Envelope(tampered, kp.publicKey).verified, false);
  });

  it('CLI enforces exit codes 0 / 1 / 2 and signs + verifies DSSE envelopes + SARIF', () => {
    const kp = genKeypair();
    const dir = plant({ 'good.json': HARDENED_JSON, 'bad.json': VULNERABLE_ALL, 'priv.pem': kp.privateKey, 'pub.pem': kp.publicKey });
    assert.equal(runCli(['--help']).status, 0); assert.equal(runCli(['--unknown']).status, 2);
    const outPath = path.join(dir, 'pci-audit.json'); const sarifPath = path.join(dir, 'pci-audit.sarif.json');
    assert.equal(runCli(['--file', path.join(dir, 'good.json'), '--sign-key', path.join(dir, 'priv.pem'), '--out', outPath, '--sarif', sarifPath, '--json']).status, 0);
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    assert.equal(runCli(['--verify', outPath, '--pubkey', path.join(dir, 'pub.pem'), '--json']).status, 0);
    const tamperedPath = path.join(dir, 'tampered.json');
    fs.writeFileSync(tamperedPath, fs.readFileSync(outPath, 'utf8').replace('"sig": "', '"sig": "AA'), 'utf8');
    assert.equal(runCli(['--verify', tamperedPath, '--pubkey', path.join(dir, 'pub.pem')]).status, 1);
    assert.equal(runCli(['--file', path.join(dir, 'bad.json')]).status, 0);
    assert.equal(runCli(['--dir', plant({})]).status, 2);
  });

  it('evidence gate: a repo with no PCI keys (allbad shape) is NOT CHECKED, never PASSED; evidence counts items not files', () => {
    const none = auditPciDssV4({ dir: plant({ 'app.js': 'const a = 1;\n', 'config.yaml': 'name: demo\nport: 80\n', 'readme.json': '{"a":1}' }) });
    assert.equal(none.verdict, 'NOT CHECKED'); assert.equal(none.exitCode, 2); assert.equal(none.inspectedFiles.length, 3);
    assert.ok(none.pciRequirements.every((r) => r.status === 'NOT CHECKED' && r.evidenceCount === 0 && /no evidence for this control found in the files read/.test(r.reason)));
    const one = auditPciDssV4({ dir: plant({ 'a.yaml': 'cde_mfa_required: true\n', 'b.yaml': 'x: 1\n', 'c.yaml': 'y: 2\n' }) });
    const r8 = one.pciRequirements.find((r) => r.requirement === 'Req.8');
    assert.equal(r8.evidenceCount, 1); assert.equal(r8.evidenceAt, 'a.yaml:1'); assert.equal(one.verdict, 'ADVISORY'); assert.match(one.markdown, /evidence at `a\.yaml:1`/);
  });

  it('JSONC: a commented tsconfig.json is read, not rejected; a genuinely broken file is NOT CHECKED for that file only', () => {
    const rep = auditPciDssV4({ dir: plant({ 'tsconfig.json': '/* eslint-disable */\n{\n  // strict\n  "compilerOptions": { "strict": true, },\n}\n', 'cde.json': HARDENED_JSON, 'broken.json': '{ nope' }) });
    assert.deepEqual(rep.notChecked.map((n) => n.path), ['broken.json']);
    assert.ok(rep.inspectedFiles.some((f) => f.path === 'tsconfig.json')); assert.equal(rep.verdict, 'ADVISORY');
  });

  it('is technical evidence, not an attestation: disclaimer in markdown, JSON, SARIF, DSSE and --help; predicate type is technical-evidence', () => {
    const kp = genKeypair();
    const rep = auditPciDssV4({ dir: plant({ 'cde.json': HARDENED_JSON }), privateKeyPem: kp.privateKey });
    assert.ok(PCI_DSS_V4_PREDICATE_TYPE.includes('/technical-evidence/') && !/attest/i.test(PCI_DSS_V4_PREDICATE_TYPE));
    assert.equal(rep.disclaimer, DISCLAIMER); assert.ok(rep.markdown.includes(DISCLAIMER));
    assert.equal(toSarif(rep).runs[0].properties.disclaimer, DISCLAIMER);
    assert.equal(JSON.parse(Buffer.from(rep.dsse.payload, 'base64').toString('utf8')).predicate.disclaimer, DISCLAIMER);
    assert.ok(runCli(['--help']).stdout.includes(DISCLAIMER));
    assert.ok(!/attest|Type II|conformity/i.test(rep.markdown.replace(DISCLAIMER, '')));
  });

  it('Req.4 carries the full v4.0.1 title and every message names v4.0.1', () => {
    const rep = auditPciDssV4({ dir: plant({ 'a.yaml': 'min_tls: "1.0"\nstore_cvv: true\ncde_mfa_required: false\n' }) });
    assert.equal(rep.pciRequirements.find((r) => r.requirement === 'Req.4').title, 'Protect Cardholder Data with Strong Cryptography During Transmission Over Open, Public Networks');
    assert.ok(rep.findings.length >= 3 && rep.findings.every((f) => f.message.includes('PCI DSS v4.0.1 Req.')));
  });
});
