'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, generateAttestationKeypair } = require('../src/core/merge-attestation');
const { FLEET_HTML_CSP, rollupFleetPosture, renderFleetMarkdown, renderFleetHtmlHeatmap, signFleetRollup, verifyFleetRollupEnvelope } = require('../src/core/fleet-posture-rollup');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-fleet-rollup.js');
const temps = [];
afterEach(() => { for (const d of temps.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmpDir = () => { const d = makeTempDir('gt-fleet-'); temps.push(d); return d; };
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(obj, null, 2)); };
function signUnitDsse(predicate, kp) {
  const payloadBuf = Buffer.from(JSON.stringify({ _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: 'unit', digest: { sha256: 'a'.repeat(64) } }], predicateType: 'https://gatetest.io/attestation/merge-verdict/v1', predicate }), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), crypto.createPrivateKey(kp.privateKeyPem)).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: kp.keyId, sig }] };
}
function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [BIN, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

describe('fleet-posture-rollup control pairs', () => {
  it('passes clean signed multi-unit fleet with deterministic digest, grade A, and 100% coverage', () => {
    const root = tmpDir(); const kp = generateAttestationKeypair();
    writeJson(path.join(root, 'payments', 'merge.dsse.json'), signUnitDsse({ verdict: 'PASSED', findings: [] }, kp));
    writeJson(path.join(root, 'billing.json'), { gateStatus: 'PASSED', findings: [] });
    writeJson(path.join(root, 'node_modules', 'ignored.json'), { gateStatus: 'BLOCKED', findings: [{ ruleId: 'bad', severity: 'BLOCKED' }] });
    const r1 = rollupFleetPosture(root, { publicKeyPem: kp.publicKeyPem, fleetName: 'Acme Core' });
    const r2 = rollupFleetPosture(root, { publicKeyPem: kp.publicKeyPem, fleetName: 'Acme Core' });
    assert.equal(r1.status, 'PASSED');
    assert.equal(r1.exitCode, 0);
    assert.deepEqual([r1.summary.totalUnits, r1.summary.coveragePct, r1.summary.grade, r1.summary.score, r1.summary.verifiedEnvelopes], [2, 100, 'A', 100, 1]);
    assert.equal(r1.evidenceDigestSha256, r2.evidenceDigestSha256);
    assert.deepEqual(r1.systemicRules, []);
  });

  it('blocks tampered Ed25519 DSSE signature immediately and ranks systemic rules across 2+ units', () => {
    const root = tmpDir(); const kp = generateAttestationKeypair(); const rogue = generateAttestationKeypair();
    writeJson(path.join(root, 'unit-a', 'att.dsse.json'), signUnitDsse({ verdict: 'PASSED', findings: [] }, rogue));
    writeJson(path.join(root, 'unit-b', 'scan.json'), { gateStatus: 'ADVISORY', findings: [{ ruleId: 'sec:cookie-flag', severity: 'ADVISORY' }, { ruleId: 'sec:zeta', severity: 'ADVISORY' }] });
    writeJson(path.join(root, 'unit-c', 'scan.json'), { gateStatus: 'BLOCKED', findings: [{ ruleId: 'sec:cookie-flag', severity: 'BLOCKED' }, { ruleId: 'sec:alpha', severity: 'ADVISORY' }] });
    writeJson(path.join(root, 'unit-d', 'scan.json'), { gateStatus: 'ADVISORY', findings: [{ ruleId: 'sec:alpha', severity: 'ADVISORY' }, { ruleId: 'sec:cookie-flag', severity: 'ADVISORY' }] });
    const res = rollupFleetPosture(root, { publicKeyPem: kp.publicKeyPem });
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    assert.ok(res.units.find((u) => u.id === 'unit-a').findings.some((f) => f.ruleId === 'fleet-envelope-signature-invalid'));
    assert.deepEqual(res.systemicRules.map((r) => [r.ruleId, r.unitCount]), [['sec:cookie-flag', 3], ['sec:alpha', 2]]);
  });

  it('enforces four-state NOT CHECKED honesty for empty dir, empty unit, and symlink escapes', () => {
    const emptyRes = rollupFleetPosture(tmpDir());
    assert.deepEqual([emptyRes.status, emptyRes.exitCode, emptyRes.summary.grade], ['NOT CHECKED', 2, 'N/A']);
    const root = tmpDir(); const ext = tmpDir();
    fs.mkdirSync(path.join(root, 'empty-unit'));
    writeJson(path.join(root, 'ok-unit', 'report.json'), { gateStatus: 'PASSED', findings: [] });
    const partial = rollupFleetPosture(root);
    assert.deepEqual([partial.status, partial.summary.coveragePct, partial.units.find((u) => u.id === 'empty-unit').grade], ['NOT CHECKED', 50, 'N/A']);
    writeJson(path.join(ext, 'secret.json'), { gateStatus: 'PASSED', findings: [] });
    fs.symlinkSync(ext, path.join(root, 'escape-link'));
    const symUnit = rollupFleetPosture(root);
    assert.equal(symUnit.status, 'NOT CHECKED');
    assert.ok(symUnit.notChecked.some((n) => n.reason === 'symlink-refused'));
    const symRoot = path.join(ext, 'fleet-link');
    fs.symlinkSync(root, symRoot);
    assert.equal(rollupFleetPosture(symRoot).exitCode, 2);
  });

  it('renders CSP-locked zero-egress escaped HTML heat-map and round-trips master DSSE attestation', () => {
    const root = tmpDir(); const kp = generateAttestationKeypair();
    writeJson(path.join(root, 'xss<script>alert(1)</script>', 'r.json'), { gateStatus: 'ADVISORY', findings: [{ ruleId: '<img src=x onerror=1>', severity: 'ADVISORY' }] });
    writeJson(path.join(root, 'clean-unit', 'r.json'), { gateStatus: 'PASSED', findings: [] });
    const rollup = rollupFleetPosture(root, { fleetName: 'Org <script>x</script>' });
    assert.equal(rollup.status, 'ADVISORY');
    const html = renderFleetHtmlHeatmap(rollup);
    assert.ok(html.includes(`<meta http-equiv="Content-Security-Policy" content="${FLEET_HTML_CSP}">`));
    assert.equal(/<script/i.test(html), false);
    assert.equal(/https?:\/\//i.test(html), false);
    assert.ok(html.includes('&lt;script&gt;'));
    assert.match(renderFleetMarkdown(rollup), /Fleet Posture Rollup:/);
    const env = signFleetRollup(rollup, kp.privateKeyPem);
    assert.equal(verifyFleetRollupEnvelope(env, kp.publicKeyPem).ok, true);
    assert.equal(verifyFleetRollupEnvelope({ ...env, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') }, kp.publicKeyPem).ok, false);
  });

  it('enforces CLI exit codes 0 / 1 / 2 across rollup, export, sign, and --verify-envelope', () => {
    const root = tmpDir(); const outDir = tmpDir(); const kp = generateAttestationKeypair();
    const [pubPath, privPath, outJson, outMd, outHtml, outEnv] = ['pub.pem', 'priv.pem', 'out.json', 'out.md', 'out.html', 'fleet.dsse.json'].map((f) => path.join(outDir, f));
    fs.writeFileSync(pubPath, kp.publicKeyPem); fs.writeFileSync(privPath, kp.privateKeyPem);
    writeJson(path.join(root, 'svc-a', 'm.dsse.json'), signUnitDsse({ verdict: 'PASSED', findings: [] }, kp));
    assert.equal(runCli(['--help']).status, 0);
    const ok = runCli(['--fleet-dir', root, '--verify-pub', pubPath, '--sign-key', privPath, '--out', outJson, '--md', outMd, '--html', outHtml, '--envelope-out', outEnv, '--json']);
    assert.equal(ok.status, 0, ok.stderr);
    assert.ok(fs.existsSync(outHtml) && fs.existsSync(outMd) && fs.existsSync(outJson));
    assert.equal(runCli(['--verify-envelope', outEnv, '--verify-pub', pubPath, '--json']).status, 0);
    const badEnvPath = path.join(outDir, 'bad.dsse.json');
    const envObj = JSON.parse(fs.readFileSync(outEnv, 'utf8'));
    envObj.signatures[0].sig = Buffer.alloc(64, 7).toString('base64');
    writeJson(badEnvPath, envObj);
    assert.equal(runCli(['--verify-envelope', badEnvPath, '--verify-pub', pubPath]).status, 1);
    writeJson(path.join(root, 'svc-b', 'bad.dsse.json'), envObj);
    assert.equal(runCli(['--fleet-dir', root, '--verify-pub', pubPath]).status, 1);
    assert.equal(runCli(['--fleet-dir', path.join(outDir, 'missing-dir')]).status, 2);
    assert.equal(runCli(['--unknown']).status, 2);
  });

  it('unrecognised JSON is NOT CHECKED (never clean); unsigned DSSE without a key is unverified; recognised controls still PASS', () => {
    const root = tmpDir(); const kp = generateAttestationKeypair();
    writeJson(path.join(root, 'junk-pkg', 'package.json'), { name: 'x', version: '1.0.0' });
    writeJson(path.join(root, 'junk-empty', 'report.json'), {});
    writeJson(path.join(root, 'junk-status', 'report.json'), { status: 'weird', results: [] });
    const r = rollupFleetPosture(root);
    for (const id of ['junk-pkg', 'junk-empty', 'junk-status']) {
      const u = r.units.find((x) => x.id === id);
      assert.deepEqual([u.status, u.score, u.grade], ['NOT CHECKED', null, 'N/A'], id);
    }
    assert.deepEqual([r.status, r.exitCode], ['NOT CHECKED', 2]);
    const ok = tmpDir();
    writeJson(path.join(ok, 'a', 'report.json'), { gateStatus: 'PASSED', findings: [] });
    writeJson(path.join(ok, 'b', 'report.json'), { runs: [{ results: [{ ruleId: 'r', level: 'warning' }] }] });
    const okRes = rollupFleetPosture(ok);
    assert.equal(okRes.units.find((x) => x.id === 'a').status, 'PASSED');
    assert.equal(okRes.units.find((x) => x.id === 'b').status, 'ADVISORY');
    const env = tmpDir();
    writeJson(path.join(env, 'u', 'merge.dsse.json'), signUnitDsse({ verdict: 'PASSED', findings: [] }, kp));
    const noKey = rollupFleetPosture(env);
    const u = noKey.units[0];
    assert.equal(u.status, 'NOT CHECKED'); assert.equal(u.unverifiedEnvelopes, 1); assert.equal(u.verifiedEnvelopes, 0);
    assert.equal(rollupFleetPosture(env, { publicKeyPem: kp.publicKeyPem }).status, 'PASSED');
  });
});
