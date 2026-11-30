'use strict';

// The packaged appliance must run the sovereign gate with no repo node_modules reachable, parse every
// source file it signs over, and never sign PASSED over a file it could not read (Doctrine 1).
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const PACKAGER = path.join(ROOT, 'scripts', 'package-sovereign-appliance.mjs');
const FILES = 6;
const env = { ...process.env, GATETEST_AIRGAP: '1', GATETEST_OFFLINE: '1', GATETEST_NO_TELEMETRY: '1', HTTPS_PROXY: 'http://127.0.0.1:9', HTTP_PROXY: 'http://127.0.0.1:9' };

function run(out, args) {
  return spawnSync(process.execPath, [path.join(out, 'bin', 'gatetest-sovereign.js'), ...args], { cwd: out, env, encoding: 'utf8', timeout: 90000 });
}

describe('Sovereign appliance bundle gate runs offline and never signs PASSED over an unread file', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bundle-gate-'));
  const out = path.join(tmp, 'bundle');
  const target = path.join(tmp, 'repo');
  const keys = path.join(tmp, 'keys');
  const pub = path.join(keys, 'attestation_ed25519.pub.pem');

  const gate = (name) => {
    const att = path.join(tmp, `${name}.json`);
    const r = run(out, ['gate', '--dir', target, '--key', path.join(keys, 'attestation_ed25519.pem'), '--attest-out', att]);
    return { r, report: JSON.parse(r.stdout), att };
  };

  it('setup: build the bundle and a clean fixture', () => {
    const b = spawnSync(process.execPath, [PACKAGER, '--out-dir', out, '--source-dir', ROOT, '--json'], { encoding: 'utf8', timeout: 90000 });
    assert.strictEqual(b.status, 0, b.stderr);
    assert.ok(!fs.existsSync(path.join(out, 'node_modules', 'typescript')));
    fs.mkdirSync(target);
    for (let i = 0; i < FILES; i += 1) fs.writeFileSync(path.join(target, `m${i}.js`), `'use strict';\nconst v${i} = ${i};\nmodule.exports = { v${i} };\n`);
    const k = run(out, ['keygen', '--out-dir', keys]);
    assert.strictEqual(k.status, 0, k.stderr);
  });

  it('parses every file and signs PASSED; the signature verifies and a tampered one is rejected', () => {
    const { r, report, att } = gate('ok');
    assert.strictEqual(report.summary.filesScanned, FILES);
    assert.strictEqual(report.summary.notCheckedCount, 0);
    assert.strictEqual(report.verdict, 'PASSED');
    assert.strictEqual(r.status, 0);
    const v = run(out, ['verify-attestation', '--file', att, '--pubkey', pub]);
    assert.strictEqual(JSON.parse(v.stdout).status, 'verified');
    const doc = JSON.parse(fs.readFileSync(att, 'utf8'));
    const payload = Buffer.from(doc.payload, 'base64').toString('utf8');
    assert.ok(payload.includes('PASSED'), 'control: the payload carries the verdict being tampered');
    doc.payload = Buffer.from(payload.replace('PASSED', 'BLOCKED')).toString('base64');
    const bad = path.join(tmp, 'tampered.json');
    fs.writeFileSync(bad, JSON.stringify(doc));
    assert.notStrictEqual(JSON.parse(run(out, ['verify-attestation', '--file', bad, '--pubkey', pub]).stdout).status, 'verified');
  });

  it('control: without the vendored parser every unparsed file is NOT CHECKED and the verdict is never PASSED', () => {
    try {
      fs.rmSync(path.join(out, 'node_modules', 'acorn'), { recursive: true });
      const { r, report, att } = gate('broken');
      assert.strictEqual(report.summary.filesScanned, 0);
      assert.strictEqual(report.summary.notCheckedCount, FILES);
      assert.strictEqual(report.verdict, 'NOT_CHECKED');
      assert.notStrictEqual(r.status, 0);
      const signed = run(out, ['verify-attestation', '--file', att, '--pubkey', pub]);
      assert.strictEqual(JSON.parse(signed.stdout).verdict, 'NOT_CHECKED');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});
