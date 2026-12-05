'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { BASELINE_RATCHET_PREDICATE_TYPE, fingerprintSarifResult, createSignedBaseline, evaluateRatchet, renderMarkdown } = require('../src/core/security-baseline-ratchet');
const { DSSE_PAYLOAD_TYPE } = require('../src/core/merge-attestation');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-ratchet.js');
const genEd25519 = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const makeSarif = (results) => ({ version: '2.1.0', runs: [{ tool: { driver: { name: 'gatetest', rules: [{ id: 'sql-injection', defaultConfiguration: { level: 'error' } }] } }, results }] });
const finding = (ruleId, uri, message, level = 'error', startLine = 10) => ({ ruleId, level, message: { text: message }, locations: [{ physicalLocation: { artifactLocation: { uri }, region: { startLine } } }] });

describe('security-baseline-ratchet', () => {
  const fSql = finding('sql-injection', './src/db/query.js', 'Unsanitized SQL query interpolation', 'error', 42);
  const fXss = finding('dom-xss', 'src\\ui\\render.js', 'Unescaped HTML sink', 'warning', 18);
  const fNew = finding('cmd-injection', 'src/jobs/run.js', 'Shell metacharacter interpolation', 'error', 9);

  it('control pair 1: signed baseline passes on identical findings across line shifts and normalized paths', () => {
    const keys = genEd25519();
    const created = createSignedBaseline(makeSarif([fSql, fXss]), { privateKeyPem: keys.privateKey, now: '2026-11-28T00:00:00.000Z' });
    assert.equal(created.ok, true);
    assert.equal(created.signed, true);
    assert.equal(created.envelope.payloadType, DSSE_PAYLOAD_TYPE);
    assert.equal(created.baseline.schema, BASELINE_RATCHET_PREDICATE_TYPE);
    assert.equal(created.baseline.entryCount, 2);

    const shifted = makeSarif([
      finding('dom-xss', 'src/ui/render.js', 'Unescaped   HTML sink', 'warning', 99),
      finding('sql-injection', 'src/db/query.js', 'Unsanitized SQL query interpolation', 'error', 105),
    ]);
    const res = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: shifted, publicKeyPem: keys.publicKey, requireSignature: true });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.exitCode, 0);
    assert.equal(res.signature.status, 'verified');
    assert.equal(res.newFindings.length, 0);
    assert.equal(res.resolvedFindings.length, 0);
    assert.equal(res.remainingFindings.length, 2);
    assert.equal(res.ratchetTightened, false);
    assert.equal(fingerprintSarifResult(fXss).artifactUri, 'src/ui/render.js');
  });

  it('control pair 2: blocks any new finding AND blocks duplicating an existing finding count (1 -> 2)', () => {
    const keys = genEd25519();
    const created = createSignedBaseline(makeSarif([fSql, fXss]), { privateKeyPem: keys.privateKey });

    const withNew = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fSql, fXss, fNew]), publicKeyPem: keys.publicKey, requireSignature: true });
    assert.equal(withNew.verdict, 'BLOCKED');
    assert.equal(withNew.exitCode, 1);
    assert.equal(withNew.reason, 'security-regression-detected');
    assert.equal(withNew.newFindings.length, 1);
    assert.equal(withNew.newFindings[0].ruleId, 'cmd-injection');

    const duplicated = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fSql, fSql, fXss]), publicKeyPem: keys.publicKey, requireSignature: true });
    assert.equal(duplicated.verdict, 'BLOCKED');
    assert.equal(duplicated.exitCode, 1);
    assert.equal(duplicated.newFindings.length, 1);
    assert.equal(duplicated.newFindings[0].baselineCount, 1);
    assert.equal(duplicated.newFindings[0].currentCount, 2);
  });

  it('control pair 3: ratchets strictly downward on resolved debt and supports advisory/failStale modes', () => {
    const keys = genEd25519();
    const created = createSignedBaseline(makeSarif([fSql, fXss]), { privateKeyPem: keys.privateKey });
    const res = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fXss]), publicKeyPem: keys.publicKey, requireSignature: true });
    assert.equal(res.verdict, 'PASSED');
    assert.equal(res.ratchetTightened, true);
    assert.equal(res.resolvedFindings.length, 1);
    assert.equal(res.nextBaseline.entryCount, 1);
    assert.match(renderMarkdown(res), /Security Baseline Ratchet: `PASSED`/);
    assert.match(renderMarkdown(res), /Resolved Legacy Debt/);

    const adv = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fXss]), publicKeyPem: keys.publicKey, warnOnUnratchetedDebt: true });
    assert.equal(adv.verdict, 'ADVISORY');
    const stale = evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fXss]), publicKeyPem: keys.publicKey, failOnStaleBaseline: true });
    assert.equal(stale.verdict, 'BLOCKED');
    assert.equal(stale.reason, 'stale-baseline-requires-ratchet');
  });

  it('control pair 4: fails closed (BLOCKED) on tampered baseline, wrong pubkey, or unsigned baseline when required', () => {
    const keys = genEd25519(); const attacker = genEd25519();
    const created = createSignedBaseline(makeSarif([fSql, fXss]), { privateKeyPem: keys.privateKey });
    const stmt = JSON.parse(Buffer.from(created.envelope.payload, 'base64').toString('utf8'));
    stmt.predicate.entryCount = 3;
    const tampered = { ...created.envelope, payload: Buffer.from(JSON.stringify(stmt), 'utf8').toString('base64') };

    assert.equal(evaluateRatchet({ baselineInput: tampered, currentSarifInput: makeSarif([fSql, fXss]), publicKeyPem: keys.publicKey }).reason, 'baseline-signature-invalid');
    assert.equal(evaluateRatchet({ baselineInput: created.envelope, currentSarifInput: makeSarif([fSql, fXss]), publicKeyPem: attacker.publicKey }).reason, 'baseline-signature-invalid');
    const rUnsigned = evaluateRatchet({ baselineInput: createSignedBaseline(makeSarif([fSql])).baseline, currentSarifInput: makeSarif([fSql]), requireSignature: true });
    assert.equal(rUnsigned.verdict, 'BLOCKED');
    assert.equal(rUnsigned.reason, 'baseline-signature-invalid');
  });

  it('control pair 5: returns NOT CHECKED (exit 2) for missing, malformed, or symlinked inputs', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ratchet-nc-'));
    try {
      const realSarif = path.join(tmp, 'real.sarif'); const linkSarif = path.join(tmp, 'link.sarif'); const badJson = path.join(tmp, 'bad.sarif');
      fs.writeFileSync(realSarif, JSON.stringify(makeSarif([fSql])));
      fs.symlinkSync(realSarif, linkSarif);
      fs.writeFileSync(badJson, '{not-valid-json');
      const base = createSignedBaseline(makeSarif([fSql])).baseline;
      assert.equal(evaluateRatchet({ baselineInput: base, currentSarifInput: path.join(tmp, 'nope.sarif') }).exitCode, 2);
      assert.equal(evaluateRatchet({ baselineInput: base, currentSarifInput: badJson }).verdict, 'NOT CHECKED');
      const rLink = evaluateRatchet({ baselineInput: base, currentSarifInput: linkSarif });
      assert.equal(rLink.verdict, 'NOT CHECKED');
      assert.equal(rLink.exitCode, 2);
      assert.match(rLink.detail, /symlink refused/i);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('control pair 6: CLI init, check, and --tighten-out enforce exit codes 0, 1, 2 end-to-end', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ratchet-cli-'));
    try {
      const keys = genEd25519();
      const privPath = path.join(tmp, 'priv.pem'); const pubPath = path.join(tmp, 'pub.pem');
      const s2 = path.join(tmp, 'day1.sarif'); const s3 = path.join(tmp, 'regressed.sarif'); const s1 = path.join(tmp, 'resolved.sarif');
      const basePath = path.join(tmp, 'baseline.dsse.json'); const tightPath = path.join(tmp, 'baseline-tight.dsse.json');
      fs.writeFileSync(privPath, keys.privateKey, { mode: 0o600 }); fs.writeFileSync(pubPath, keys.publicKey);
      fs.writeFileSync(s2, JSON.stringify(makeSarif([fSql, fXss]))); fs.writeFileSync(s3, JSON.stringify(makeSarif([fSql, fXss, fNew]))); fs.writeFileSync(s1, JSON.stringify(makeSarif([fXss])));

      const runCli = (args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8' });
      const rInit = runCli(['init', '--sarif', s2, '--out', basePath, '--sign-key', privPath, '--json']);
      assert.equal(rInit.status, 0, rInit.stderr); assert.equal(JSON.parse(rInit.stdout).entryCount, 2);

      const rPass = runCli(['check', '--baseline', basePath, '--sarif', s2, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.equal(rPass.status, 0, rPass.stderr); assert.equal(JSON.parse(rPass.stdout).verdict, 'PASSED');

      const rBlock = runCli(['check', '--baseline', basePath, '--sarif', s3, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.equal(rBlock.status, 1); assert.equal(JSON.parse(rBlock.stdout).verdict, 'BLOCKED');

      const rTight = runCli(['check', '--baseline', basePath, '--sarif', s1, '--pubkey', pubPath, '--require-signature', '--tighten-out', tightPath, '--sign-key', privPath, '--json']);
      assert.equal(rTight.status, 0, rTight.stderr); assert.equal(JSON.parse(rTight.stdout).ratchetTightened, true);

      const rReintroduce = runCli(['check', '--baseline', tightPath, '--sarif', s2, '--pubkey', pubPath, '--require-signature', '--json']);
      assert.equal(rReintroduce.status, 1); assert.equal(JSON.parse(rReintroduce.stdout).newFindings.length, 1);

      assert.equal(runCli(['check', '--baseline', basePath, '--sarif', path.join(tmp, 'missing.sarif'), '--pubkey', pubPath]).status, 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
