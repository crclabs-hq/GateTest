'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { auditServiceMesh, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/service-mesh-mtls-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-mesh-audit.js');

function withTempDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-mesh-audit-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content, 'utf8');
    }
    return fn(dir);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function runCli(args) {
  try { return { status: 0, stdout: execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8' }), stderr: '' }; }
  catch (err) { return { status: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || '') }; }
}

const VULNERABLE_MANIFESTS = {
  'mesh/mtls.yaml': `apiVersion: security.istio.io/v1beta1\nkind: PeerAuthentication\nmetadata: { name: default, namespace: payments }\nspec:\n  mtls: { mode: PERMISSIVE }\n  portLevelMtls:\n    "8080": { mode: DISABLE }\n---\napiVersion: networking.istio.io/v1beta1\nkind: DestinationRule\nmetadata: { name: legacy-dr, namespace: payments }\nspec:\n  host: ledger.payments.svc.cluster.local\n  trafficPolicy: { tls: { mode: DISABLE } }\n`,
  'mesh/authz.yaml': `apiVersion: security.istio.io/v1beta1\nkind: AuthorizationPolicy\nmetadata: { name: open-allow, namespace: payments }\nspec:\n  rules:\n    - {}\n    - from: [{ source: { principals: ["*"] } }]\n    - from: [{ source: { namespaces: ["*"] } }]\n`,
  'mesh/gateways.yaml': `apiVersion: networking.istio.io/v1beta1\nkind: Gateway\nmetadata: { name: edge-gw, namespace: istio-system }\nspec:\n  servers:\n    - port: { number: 80, name: http, protocol: HTTP }\n      hosts: ["app.example.internal"]\n    - port: { number: 443, name: https, protocol: HTTPS }\n      tls: { mode: SIMPLE, minProtocolVersion: TLSV1_0 }\n      hosts: ["app.example.internal"]\n---\napiVersion: gateway.networking.k8s.io/v1\nkind: Gateway\nmetadata: { name: k8s-gw, namespace: istio-system }\nspec:\n  listeners:\n    - { name: http, port: 80, protocol: HTTP }\n`,
  'mesh/egress.yaml': `apiVersion: networking.istio.io/v1beta1\nkind: ServiceEntry\nmetadata: { name: wildcard-egress, namespace: payments }\nspec:\n  hosts: ["*.com"]\n  location: MESH_EXTERNAL\n`,
};

const HARDENED_MANIFESTS = {
  'mesh/strict.yaml': `apiVersion: security.istio.io/v1beta1\nkind: PeerAuthentication\nmetadata: { name: default, namespace: payments }\nspec:\n  mtls: { mode: STRICT }\n---\napiVersion: networking.istio.io/v1beta1\nkind: DestinationRule\nmetadata: { name: strict-dr, namespace: payments }\nspec:\n  host: ledger.payments.svc.cluster.local\n  trafficPolicy: { tls: { mode: ISTIO_MUTUAL } }\n---\napiVersion: security.istio.io/v1beta1\nkind: AuthorizationPolicy\nmetadata: { name: scoped-allow, namespace: payments }\nspec:\n  action: ALLOW\n  rules:\n    - from: [{ source: { principals: ["cluster.local/ns/payments/sa/checkout"] } }]\n---\napiVersion: networking.istio.io/v1beta1\nkind: Gateway\nmetadata: { name: edge-gw, namespace: istio-system }\nspec:\n  servers:\n    - port: { number: 80, name: http, protocol: HTTP }\n      tls: { httpsRedirect: true }\n      hosts: ["app.example.internal"]\n    - port: { number: 443, name: https, protocol: HTTPS }\n      tls: { mode: SIMPLE, minProtocolVersion: TLSV1_3 }\n      hosts: ["app.example.internal"]\n---\napiVersion: networking.istio.io/v1beta1\nkind: ServiceEntry\nmetadata: { name: internal-svc, namespace: payments }\nspec:\n  hosts: ["vault.internal.local"]\n  location: MESH_INTERNAL\n`,
};

describe('service-mesh-mtls-auditor control pairs', () => {
  it('detects all 4 rules on vulnerable Istio and Gateway API manifests and returns BLOCKED', () => {
    withTempDir(VULNERABLE_MANIFESTS, (dir) => {
      const report = auditServiceMesh(dir);
      assert.equal(report.status, 'BLOCKED');
      assert.deepEqual(report.summary, {
        filesAudited: 4, manifestsAudited: 6, peerAuths: 1, authzPolicies: 1, gateways: 2, serviceEntries: 1, blocking: 10, advisory: 0,
      });
      assert.deepEqual([...new Set(report.findings.map((f) => f.rule))].sort(), [
        'auth-bypass:mesh-authz-allow-all',
        'security:mesh-unrestricted-egress',
        'tls-security:mesh-gateway-cleartext-or-weak-tls',
        'tls-security:mesh-mtls-not-strict',
      ]);
      assert.match(formatMarkdown(report), /BLOCKED/);
      const sarif = formatSarif(report);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, 10);
    });
  });

  it('passes cleanly with 0 findings on hardened STRICT mTLS and scoped manifests', () => {
    withTempDir(HARDENED_MANIFESTS, (dir) => {
      const report = auditServiceMesh(dir);
      assert.equal(report.status, 'PASSED');
      assert.equal(report.summary.manifestsAudited, 5);
      assert.equal(report.findings.length, 0);
    });
  });

  it('returns ADVISORY for non-wildcard MESH_EXTERNAL ServiceEntry and respects --strict', () => {
    withTempDir({
      'egress.yaml': 'apiVersion: networking.istio.io/v1beta1\nkind: ServiceEntry\nmetadata: { name: partner }\nspec:\n  hosts: ["api.partner.example.com"]\n  location: MESH_EXTERNAL\n',
    }, (dir) => {
      const report = auditServiceMesh(dir);
      assert.equal(report.status, 'ADVISORY');
      assert.equal(report.summary.advisory, 1);
      assert.equal(report.findings[0].rule, 'security:mesh-unrestricted-egress');
      assert.equal(runCli(['--target', dir, '--format', 'json']).status, 0);
      assert.equal(runCli(['--target', dir, '--format', 'json', '--strict']).status, 1);
    });
  });

  it('returns NOT CHECKED for empty directory with no mesh manifests', () => {
    withTempDir({}, (dir) => {
      const report = auditServiceMesh(dir);
      assert.equal(report.status, 'NOT CHECKED');
      assert.equal(report.summary.manifestsAudited, 0);
    });
  });

  it('CLI supports json/md/sarif and Ed25519 DSSE signing with tamper rejection', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const other = crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' } });
    withTempDir({ ...HARDENED_MANIFESTS, 'key.pem': privateKey }, (dir) => {
      const outPath = path.join(dir, 'signed.json');
      const res = runCli(['--target', path.join(dir, 'mesh'), '--format', 'json', '--sign-key', path.join(dir, 'key.pem'), '--out', outPath]);
      assert.equal(res.status, 0);
      const parsed = JSON.parse(fs.readFileSync(outPath, 'utf8'));
      assert.equal(parsed.status, 'PASSED');
      assert.equal(verifyDsse(parsed.dsse, publicKey).ok, true);
      assert.equal(verifyDsse(parsed.dsse, other.publicKey).ok, false);
      const tampered = { ...parsed.dsse, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') };
      assert.equal(verifyDsse(tampered, publicKey).ok, false);
      assert.equal(runCli(['--target', path.join(dir, 'mesh'), '--format', 'md']).status, 0);
      assert.equal(JSON.parse(runCli(['--target', path.join(dir, 'mesh'), '--format', 'sarif']).stdout).version, '2.1.0');
      assert.equal(verifyDsse(signDsse(parsed, privateKey), publicKey).reportStatus, 'PASSED');
    });
  });
});
