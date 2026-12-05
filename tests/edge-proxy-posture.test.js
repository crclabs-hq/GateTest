'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EDGE_PROXY_PREDICATE_TYPE, auditEdgeProxy, toSarif, renderMarkdown, signEdgeProxyReport, verifyEdgeProxyEnvelope } = require('../src/core/edge-proxy-posture');

const CLI_PATH = path.resolve(__dirname, '..', 'bin', 'gatetest-proxy-audit.js');
const tmpDirs = [];
const makeTempDir = (p = 'gt-edge-proxy-') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), p)); tmpDirs.push(d); return d; };
const writeFiles = (root, files) => {
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
};
const genEd25519 = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const HARDENED_NGINX = '# Comment ssl_protocols SSLv3 ignored\nserver {\n  server_tokens off;\n  ssl_protocols TLSv1.2 TLSv1.3;\n  autoindex off;\n  add_header Strict-Transport-Security "max-age=31536000" always;\n  add_header X-Content-Type-Options "nosniff" always;\n  add_header Access-Control-Allow-Origin "https://app.example.invalid" always;\n  add_header Access-Control-Allow-Credentials "true" always;\n  location / { proxy_pass http://upstream-app.internal:8080$request_uri; }\n}\n';
const HARDENED_CADDY = 'app.example.invalid {\n  tls {\n    protocols tls1.2 tls1.3\n  }\n  header {\n    Strict-Transport-Security "max-age=31536000"\n    X-Content-Type-Options "nosniff"\n  }\n  file_server\n  reverse_proxy upstream-app.internal:8080\n}\n';
const HARDENED_APACHE = '# Hardened Apache\nSSLProtocol all -SSLv3 -TLSv1 -TLSv1.1\nServerTokens Prod\nOptions -Indexes\nHeader always set Strict-Transport-Security "max-age=31536000"\nHeader always set X-Content-Type-Options "nosniff"\n';

describe('edge-proxy-posture: clean controls & Ed25519 DSSE', () => {
  it('passes hardened Nginx, Caddy, and Apache configs with deterministic digests and signed DSSE', () => {
    const dir = makeTempDir();
    writeFiles(dir, { 'nginx.conf': HARDENED_NGINX, Caddyfile: HARDENED_CADDY, '.htaccess': HARDENED_APACHE });
    const first = auditEdgeProxy(dir);
    const second = auditEdgeProxy(dir);
    assert.equal(first.verdict, 'PASSED');
    assert.equal(first.exitCode, 0);
    assert.equal(first.auditedFiles.length, 3);
    assert.deepEqual(first.findings, []);
    assert.deepEqual(first.notChecked, []);
    assert.match(first.configDigestSha256, /^[0-9a-f]{64}$/);
    assert.equal(first.configDigestSha256, second.configDigestSha256);
    assert.match(renderMarkdown(first), /Edge Proxy Posture Audit: PASSED/);
    const { publicKey, privateKey } = genEd25519();
    const verified = verifyEdgeProxyEnvelope(signEdgeProxyReport(first, privateKey), publicKey);
    assert.equal(verified.verified, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.predicateType, EDGE_PROXY_PREDICATE_TYPE);
    assert.equal(verified.configDigestSha256, first.configDigestSha256);
  });
});

describe('edge-proxy-posture: control pairs for all 5 rules', () => {
  it('blocks deprecated TLS, wildcard CORS + creds, directory listing, dynamic SSRF and emits SARIF 2.1.0', () => {
    const dir = makeTempDir();
    writeFiles(dir, {
      'nginx.conf': 'ssl_protocols TLSv1.1 TLSv1.2;\nautoindex on;\nadd_header Access-Control-Allow-Origin *;\nadd_header Access-Control-Allow-Credentials true;\nadd_header Strict-Transport-Security "max-age=31536000";\nadd_header X-Content-Type-Options "nosniff";\nproxy_pass http://$arg_url;\n',
      Caddyfile: 'tls {\n  protocols tls1.0 tls1.3\n}\nheader Strict-Transport-Security "max-age=31536000"\nheader X-Content-Type-Options "nosniff"\nfile_server browse\n',
      '.htaccess': 'SSLProtocol TLSv1 TLSv1.2\nOptions +Indexes\nHeader set Strict-Transport-Security "max-age=31536000"\nHeader set X-Content-Type-Options "nosniff"\n',
    });
    const res = auditEdgeProxy(dir);
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    const rules = res.findings.map((f) => f.ruleId);
    assert.equal(rules.filter((r) => r === 'tls-security:deprecated-tls-protocol').length, 3);
    assert.equal(rules.filter((r) => r === 'web-headers:wildcard-cors-with-credentials').length, 1);
    assert.equal(rules.filter((r) => r === 'web-headers:directory-listing-enabled').length, 3);
    assert.equal(rules.filter((r) => r === 'web-headers:dynamic-upstream-ssrf').length, 1);
    const sarif = toSarif(res);
    assert.equal(sarif.version, '2.1.0');
    assert.equal(sarif.runs[0].results.length, res.findings.length);
    assert.ok(sarif.runs[0].results.every((r) => r.level === 'error'));
  });

  it('blocks reflected $http_origin with credentials and emits ADVISORY for missing headers / server_tokens on', () => {
    const dirRefl = makeTempDir('gt-refl-');
    writeFiles(dirRefl, { 'site.conf': 'add_header Access-Control-Allow-Origin $http_origin;\nadd_header Access-Control-Allow-Credentials true;\nadd_header Strict-Transport-Security "max-age=31536000";\nadd_header X-Content-Type-Options "nosniff";\n' });
    assert.equal(auditEdgeProxy(dirRefl).verdict, 'BLOCKED');

    const dirAdv = makeTempDir('gt-adv-');
    writeFiles(dirAdv, { 'nginx.conf': 'server_tokens on;\nssl_protocols TLSv1.2 TLSv1.3;\n', 'httpd.conf': 'ServerTokens Full\nSSLProtocol all -SSLv3 -TLSv1 -TLSv1.1\n' });
    const adv = auditEdgeProxy(dirAdv);
    assert.equal(adv.verdict, 'ADVISORY');
    assert.equal(adv.exitCode, 0);
    assert.ok(adv.findings.length >= 4);
    assert.ok(adv.findings.every((f) => f.ruleId === 'web-headers:missing-baseline-security-headers' && f.severity === 'ADVISORY'));
  });
});

describe('edge-proxy-posture: four-state honesty, tamper rejection & CLI exit codes', () => {
  it('returns NOT CHECKED (exit 2) for empty/missing/symlink and rejects wrong key or tampered DSSE', () => {
    const empty = makeTempDir('gt-empty-');
    assert.equal(auditEdgeProxy(empty).verdict, 'NOT CHECKED');
    assert.equal(auditEdgeProxy(empty).exitCode, 2);
    assert.equal(auditEdgeProxy(path.join(empty, 'missing.conf')).verdict, 'NOT CHECKED');
    const outside = makeTempDir('gt-out-');
    const realConf = path.join(outside, 'nginx.conf');
    fs.writeFileSync(realConf, HARDENED_NGINX, 'utf8');
    const symDir = makeTempDir('gt-sym-');
    fs.symlinkSync(realConf, path.join(symDir, 'nginx.conf'));
    const symRes = auditEdgeProxy(symDir);
    assert.equal(symRes.verdict, 'NOT CHECKED');
    assert.equal(symRes.exitCode, 2);
    assert.ok(symRes.notChecked.some((n) => n.path === 'nginx.conf' && n.reason === 'symlink-refused'));
    const pairA = genEd25519();
    const pairB = genEd25519();
    const signed = signEdgeProxyReport(auditEdgeProxy(outside), pairA.privateKey, 'custom-key-id');
    assert.equal(verifyEdgeProxyEnvelope(signed, pairA.publicKey).verified, true);
    assert.equal(verifyEdgeProxyEnvelope(signed, pairB.publicKey).verified, false);
    assert.equal(verifyEdgeProxyEnvelope({ ...signed, payload: Buffer.from('{"tampered":true}', 'utf8').toString('base64') }, pairA.publicKey).verified, false);
  });

  it('runs CLI end-to-end with --dir, --file, --sign-key, --out, --sarif, --verify and exit codes 0 / 1 / 2', () => {
    const root = makeTempDir('gt-cli-');
    const { publicKey, privateKey } = genEd25519();
    const [privPath, pubPath, outPath, sarifPath, advFile, badFile] = ['priv.pem', 'pub.pem', 'report.json', 'report.sarif', 'adv.conf', 'bad.conf'].map((n) => path.join(root, n));
    const [cleanDir, emptyDir] = ['clean', 'empty'].map((n) => path.join(root, n));
    fs.writeFileSync(privPath, privateKey, 'utf8');
    fs.writeFileSync(pubPath, publicKey, 'utf8');
    fs.writeFileSync(advFile, 'server_tokens on;\n', 'utf8');
    fs.writeFileSync(badFile, 'autoindex on;\n', 'utf8');
    fs.mkdirSync(emptyDir, { recursive: true });
    writeFiles(cleanDir, { 'nginx.conf': HARDENED_NGINX });

    assert.match(execFileSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' }), /--sarif/);
    const passRun = spawnSync(process.execPath, [CLI_PATH, '--dir', cleanDir, '--sign-key', privPath, '--out', outPath, '--sarif', sarifPath, '--json'], { encoding: 'utf8' });
    assert.equal(passRun.status, 0, passRun.stderr);
    assert.equal(JSON.parse(fs.readFileSync(outPath, 'utf8')).verdict, 'PASSED');
    assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
    const verifyOk = spawnSync(process.execPath, [CLI_PATH, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' });
    assert.equal(verifyOk.status, 0, verifyOk.stderr);
    assert.equal(JSON.parse(verifyOk.stdout).verified, true);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--file', advFile, '--json'], { encoding: 'utf8' }).status, 0);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--file', badFile, '--json'], { encoding: 'utf8' }).status, 1);
    assert.equal(spawnSync(process.execPath, [CLI_PATH, '--dir', emptyDir, '--json'], { encoding: 'utf8' }).status, 2);
  });
});
