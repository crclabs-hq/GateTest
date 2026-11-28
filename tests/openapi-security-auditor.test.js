'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { OPENAPI_AUDIT_PREDICATE_TYPE, auditOpenApiSpec, auditOpenApiFile, verifyOpenApiAuditDsse } = require('../src/core/openapi-security-auditor');

const BIN = path.join(__dirname, '..', 'bin', 'gatetest-api-audit.js');
const dirs = [];
const tmpDir = () => { const d = makeTempDir('gt-openapi-audit-'); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const makeKeypair = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

const HARDENED_YAML = [
  "openapi: '3.1.0'", 'info:', '  title: Sovereign Orders API', 'servers:', '  - url: https://api.example.invalid/v1',
  'security:', '  - bearerAuth: []', 'components:', '  securitySchemes:', '    bearerAuth:', '      type: http', '      scheme: bearer',
  'paths:',
  '  /health:', '    get:', '      security: []', '      responses:', "        '200': { description: OK }",
  '  /v1/auth/login:', '    post:', '      security: []', '      responses:', "        '200': { description: Token }",
  '  /v1/orders:', '    post:', '      responses:', "        '201': { description: Created }", "        '401': { description: Unauthorized }", "        '403': { description: Forbidden }",
  '  /v1/orders/{id}:', '    delete:', '      responses:', "        '204': { description: Deleted }", "        '401': { description: Unauthorized }",
].join('\n');

const HARDENED_JSON = {
  openapi: '3.1.0', info: { title: 'Sovereign JSON API' }, servers: [{ url: 'https://api.example.invalid/v1' }],
  security: [{ apiKeyHeader: [] }],
  components: { securitySchemes: { apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-Api-Key' } } },
  paths: { '/health': { get: { security: [], responses: { 200: { description: 'OK' } } } }, '/v1/items': { post: { responses: { 201: { description: 'Created' }, 403: { description: 'Forbidden' } } } } },
};

describe('OpenAPI security posture auditor — positive hardened controls', () => {
  it('passes hardened OpenAPI 3.1 YAML and JSON specs with Ed25519 DSSE sign/verify', () => {
    const yamlPath = path.join(tmpDir(), 'hardened.yaml');
    fs.writeFileSync(yamlPath, HARDENED_YAML, 'utf8');
    const { publicKey, privateKey } = makeKeypair();
    const yamlRes = auditOpenApiFile(yamlPath, { signKeyPem: privateKey });
    assert.equal(yamlRes.verdict, 'PASSED');
    assert.equal(yamlRes.exitCode, 0);
    assert.deepEqual(yamlRes.findings, []);
    assert.match(yamlRes.specDigestSha256, /^[0-9a-f]{64}$/);
    const verified = verifyOpenApiAuditDsse(yamlRes.dsse, publicKey);
    assert.equal(verified.verified, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.statement.predicateType, OPENAPI_AUDIT_PREDICATE_TYPE);
    const jsonRes = auditOpenApiSpec(HARDENED_JSON);
    assert.equal(jsonRes.verdict, 'PASSED');
    assert.equal(jsonRes.exitCode, 0);
    assert.deepEqual(jsonRes.findings, []);
  });
});

describe('OpenAPI security posture auditor — negative & advisory controls', () => {
  it('blocks unauthenticated DELETE, security:[] override, cleartext HTTP, and query secret', () => {
    const res = auditOpenApiSpec({
      openapi: '3.0.3', servers: [{ url: 'http://api.example.invalid/v1' }], security: [{ bearerAuth: [] }],
      components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' }, queryKey: { type: 'apiKey', in: 'query', name: 'key' } } },
      paths: { '/v1/users/{id}': { delete: { security: [], parameters: [{ name: 'access_token', in: 'query' }], responses: { 200: { description: 'Deleted' } } } } },
    });
    assert.equal(res.verdict, 'BLOCKED');
    assert.equal(res.exitCode, 1);
    const rules = new Set(res.findings.map((f) => f.ruleId));
    assert.ok(rules.has('openapi-drift:unauthenticated-mutating-operation'));
    assert.ok(rules.has('openapi-drift:cleartext-server-url'));
    assert.ok(rules.has('openapi-drift:secret-in-query-param'));
  });

  it('emits ADVISORY for missing 401/403 and solo basic auth; stays quiet when bearer exists', () => {
    const advisory = auditOpenApiSpec({
      openapi: '3.1.0', servers: [{ url: 'https://api.example.invalid' }], security: [{ basicAuth: [] }],
      components: { securitySchemes: { basicAuth: { type: 'http', scheme: 'basic' } } },
      paths: { '/v1/records': { post: { responses: { 201: { description: 'Created' } } } } },
    });
    assert.equal(advisory.verdict, 'ADVISORY');
    assert.equal(advisory.exitCode, 0);
    const rules = new Set(advisory.findings.map((f) => f.ruleId));
    assert.ok(rules.has('openapi-drift:missing-auth-error-responses'));
    assert.ok(rules.has('openapi-drift:weak-basic-auth-scheme'));
    const withBearer = auditOpenApiSpec({
      openapi: '3.1.0', servers: [{ url: 'https://api.example.invalid' }], security: [{ bearerAuth: [] }],
      components: { securitySchemes: { basicAuth: { type: 'http', scheme: 'basic' }, bearerAuth: { type: 'http', scheme: 'bearer' } } },
      paths: { '/v1/records': { post: { responses: { 201: { description: 'Created' }, 401: { description: 'Unauthorized' } } } } },
    });
    assert.equal(withBearer.verdict, 'PASSED');
  });
});

describe('OpenAPI security posture auditor — honesty, symlinks, tampering & CLI e2e', () => {
  it('returns NOT CHECKED on malformed/non-OpenAPI specs and rejects tampered DSSE', () => {
    assert.equal(auditOpenApiSpec({ title: 'not openapi' }).verdict, 'NOT CHECKED');
    assert.equal(auditOpenApiSpec({ openapi: '3.1.0', paths: {} }).exitCode, 2);
    const brokenPath = path.join(tmpDir(), 'broken.json');
    fs.writeFileSync(brokenPath, '{not-json', 'utf8');
    assert.equal(auditOpenApiFile(brokenPath).exitCode, 2);
    const { publicKey, privateKey } = makeKeypair();
    const signed = auditOpenApiSpec(HARDENED_JSON, { signKeyPem: privateKey });
    assert.equal(verifyOpenApiAuditDsse({ ...signed.dsse, payload: Buffer.from('{"tampered":true}').toString('base64') }, publicKey).verified, false);
  });

  it('runs bin/gatetest-api-audit.js end-to-end and refuses symlinked --spec and --out', () => {
    const dir = tmpDir();
    const [specPath, badPath, privPath, pubPath, outPath] = ['api.yaml', 'bad.json', 'priv.pem', 'pub.pem', 'audit.json'].map((f) => path.join(dir, f));
    const { publicKey, privateKey } = makeKeypair();
    fs.writeFileSync(specPath, HARDENED_YAML, 'utf8');
    fs.writeFileSync(badPath, JSON.stringify({ openapi: '3.1.0', servers: [{ url: 'http://api.example.invalid' }], paths: { '/v1/x': { delete: { responses: { 200: { description: 'ok' } } } } } }), 'utf8');
    fs.writeFileSync(privPath, privateKey, 'utf8');
    fs.writeFileSync(pubPath, publicKey, 'utf8');

    assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--spec', specPath, '--sign-key', privPath, '--out', outPath, '--json'], { encoding: 'utf8' })).verdict, 'PASSED');
    assert.equal(JSON.parse(execFileSync(process.execPath, [BIN, '--verify', outPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' })).verified, true);
    assert.equal(spawnSync(process.execPath, [BIN, '--spec', badPath, '--json'], { encoding: 'utf8' }).status, 1);

    const tamperedPath = path.join(dir, 'tampered.json');
    const parsedOut = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    parsedOut.dsse.payload = Buffer.from('{"tampered":true}').toString('base64');
    fs.writeFileSync(tamperedPath, JSON.stringify(parsedOut), 'utf8');
    assert.equal(spawnSync(process.execPath, [BIN, '--verify', tamperedPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }).status, 1);

    const symSpec = path.join(dir, 'sym-spec.yaml');
    fs.symlinkSync(specPath, symSpec);
    assert.equal(spawnSync(process.execPath, [BIN, '--spec', symSpec, '--json'], { encoding: 'utf8' }).status, 2);
    const target = path.join(dir, 'protected.txt');
    const symOut = path.join(dir, 'sym-out.json');
    fs.writeFileSync(target, 'keep-me', 'utf8');
    fs.symlinkSync(target, symOut);
    assert.equal(spawnSync(process.execPath, [BIN, '--spec', specPath, '--out', symOut, '--json'], { encoding: 'utf8' }).status, 2);
    assert.equal(fs.readFileSync(target, 'utf8'), 'keep-me');
  });
});
