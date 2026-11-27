'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  SECURITY_HEADERS, canonicalJson, readContainedJson, createSovereignConsoleServer, startSovereignConsole,
} = require('../src/core/sovereign-console');

describe('sovereign-console: loopback-only zero-egress audit console', () => {
  const tempDirs = [];
  const mkDir = (prefix) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
  after(() => { for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('refuses non-loopback bind hosts fail-closed', () => {
    const dir = mkDir('gt-console-host-');
    for (const badHost of ['0.0.0.0', '::', '192.168.1.10', 'example.com']) {
      assert.throws(() => createSovereignConsoleServer({ evidenceDir: dir, host: badHost }), /refuses non-loopback host/i);
    }
    const server = createSovereignConsoleServer({ evidenceDir: dir, host: '127.0.0.1' });
    assert.throws(() => server.listen(0, '0.0.0.0'), /refuses non-loopback host/i);
  });

  it('serves hardened HTML, verifies Ed25519 offline, escapes XSS, serves /api/evidence & /healthz, and rejects POST with 405', async () => {
    const dir = mkDir('gt-console-live-');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const payload = { commit: 'abc1234', verdict: 'BLOCKED', timestamp: '2026-11-27T00:00:00Z' };
    const signature = crypto.sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64');

    fs.writeFileSync(path.join(dir, 'attestation.ed25519.json'), JSON.stringify({ algorithm: 'Ed25519', keyId: 'key-sov-01', payload, signature }));
    fs.writeFileSync(path.join(dir, 'sbom.cdx.json'), JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ name: 'acorn', version: '8.14.0' }, { name: 'zod', version: '3.24.0' }], dependencies: [{ ref: 'root', dependsOn: [] }] }));
    fs.writeFileSync(path.join(dir, 'aibom.cdx.json'), JSON.stringify({ bomFormat: 'CycloneDX', specVersion: '1.6', components: [{ type: 'machine-learning-model', name: 'local-embedder', version: '1.0.0' }] }));
    fs.writeFileSync(path.join(dir, 'invariants.json'), JSON.stringify({ packName: 'bank-invariants', verification: { verified: ['tenant-scope'], unproven: [] }, findings: [] }));
    fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({
      gatetest: { gateStatus: 'BLOCKED', timestamp: '2026-11-27T00:00:00Z' },
      findings: [{ rule: 'security:xss-sink', severity: 'error', standing: 'proven', file: 'src/render.js', line: 42, message: 'Untrusted input <script>alert(1)</script> reached sink' }],
    }));

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, publicKeyPem });
    try {
      const homeRes = await fetch(`${instance.url}/`);
      assert.equal(homeRes.status, 200);
      for (const [k, v] of Object.entries(SECURITY_HEADERS)) {
        assert.equal(homeRes.headers.get(k.toLowerCase()), v, `header ${k}`);
      }
      const html = await homeRes.text();
      assert.ok(html.includes('BLOCKED') && html.includes('VERIFIED') && html.includes('2 SBOM') && html.includes('1 AIBOM'));
      assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), 'XSS payload must be HTML-escaped');
      assert.ok(!html.includes('<script>alert(1)</script>'), 'raw script tag must never render');

      const apiRes = await fetch(`${instance.url}/api/evidence`);
      assert.equal(apiRes.status, 200);
      assert.equal(apiRes.headers.get('cache-control'), 'private, no-store');
      const evidence = await apiRes.json();
      assert.equal(evidence.verdict, 'BLOCKED');
      assert.equal(evidence.attestation.verified, true);
      assert.equal(evidence.attestation.status, 'VERIFIED');
      assert.equal(evidence.sbom.componentCount, 2);
      assert.equal(evidence.aibom.componentCount, 1);
      assert.equal(evidence.invariants.verifiedRules, 1);
      assert.equal(evidence.findings.length, 1);

      const healthRes = await fetch(`${instance.url}/healthz`);
      assert.equal(healthRes.status, 200);
      assert.deepEqual(await healthRes.json(), { ok: true, mode: 'sovereign-loopback', evidenceDir: path.resolve(dir) });

      const postRes = await fetch(`${instance.url}/`, { method: 'POST', body: '{}' });
      assert.equal(postRes.status, 405);
      assert.equal(postRes.headers.get('x-frame-options'), 'DENY');
      assert.equal(postRes.headers.get('cache-control'), 'private, no-store');
    } finally {
      await instance.close();
    }
  });

  it('refuses symlinks escaping evidenceDir and path traversal via realpath containment', async () => {
    const outside = mkDir('gt-console-outside-');
    const dir = mkDir('gt-console-escape-');
    const secretFile = path.join(outside, 'secret.json');
    fs.writeFileSync(secretFile, JSON.stringify({ gatetest: { gateStatus: 'PASSED' }, secret: 'DO_NOT_LEAK_42' }));
    fs.symlinkSync(secretFile, path.join(dir, 'report.json'));

    const directEscape = readContainedJson(dir, 'report.json');
    assert.equal(directEscape.status, 'refused');
    assert.match(directEscape.reason, /escapes evidence directory/i);
    assert.equal(readContainedJson(dir, '../secret.json').status, 'refused');

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0 });
    try {
      const apiRes = await fetch(`${instance.url}/api/evidence`);
      assert.equal(apiRes.status, 200);
      const raw = await apiRes.text();
      assert.ok(!raw.includes('DO_NOT_LEAK_42'), 'escaped symlink content must never leak');
      const data = JSON.parse(raw);
      assert.equal(data.verdict, 'BLOCKED');
      assert.equal(data.refusedFiles.length, 1);
      assert.equal(data.refusedFiles[0].file, 'report.json');
    } finally {
      await instance.close();
    }
  });

  it('reports INVALID when Ed25519 attestation is tampered offline', async () => {
    const dir = mkDir('gt-console-tamper-');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const sig = crypto.sign(null, Buffer.from(canonicalJson({ verdict: 'BLOCKED' }), 'utf8'), privateKey).toString('base64');
    fs.writeFileSync(path.join(dir, 'attestation.ed25519.json'), JSON.stringify({ algorithm: 'Ed25519', payload: { verdict: 'PASSED' }, signature: sig }));

    const instance = await startSovereignConsole({ evidenceDir: dir, host: '127.0.0.1', port: 0, publicKeyPem });
    try {
      const data = await (await fetch(`${instance.url}/api/evidence`)).json();
      assert.equal(data.attestation.verified, false);
      assert.equal(data.attestation.status, 'INVALID');
    } finally {
      await instance.close();
    }
  });
});
