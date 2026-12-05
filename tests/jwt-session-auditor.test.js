'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const { JWT_AUDIT_PREDICATE_TYPE, auditTarget, formatMarkdown, formatSarif, signDsse, verifyDsse } = require('../src/core/jwt-session-auditor');

const CLI = path.resolve(__dirname, '../bin/gatetest-jwt-audit.js');
const b64u = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const makeJwt = (header, payload, sig = 'sig_valid_sample_bytes') => `${b64u(header)}.${b64u(payload)}.${sig}`;
const runCli = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 15000 });
const genKeys = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const write = (root, rel, content) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content, 'utf8'); return p; };
function withTempDir(fn) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-jwt-audit-')); try { return fn(dir); } finally { fs.rmSync(dir, { recursive: true, force: true }); } }

const HARDENED_JWT = makeJwt({ alg: 'EdDSA', typ: 'JWT', kid: 'k1' }, { sub: 'u1', iss: 'https://auth.example.com', aud: 'api', iat: 1700000000, exp: 1700003600 });
const HARDENED_RS256 = makeJwt({ alg: 'RS256', typ: 'JWT' }, { sub: 'u2', iss: 'https://auth.example.com', aud: ['api'], iat: 1700000000, exp: 1700001800 });

describe('jwt-session-auditor: control pairs for all 7 rules', () => {
  it('hardened EdDSA/RS256 JWTs + strong cookies return PASSED with 0 findings', () => withTempDir((dir) => {
    write(dir, 'auth-session.json', JSON.stringify({
      alg: 'EdDSA', tokens: [HARDENED_JWT, HARDENED_RS256],
      cookie: { name: 'sid', httpOnly: true, secure: true, sameSite: 'Strict' },
      setCookie: ['session_id=abc; HttpOnly; Secure; SameSite=Strict; Path=/'],
    }));
    write(dir, 'node_modules/ignored-jwt.json', JSON.stringify({ alg: 'none', secret: 'short' }));
    const res = auditTarget(dir);
    assert.equal(res.status, 'PASSED');
    assert.equal(res.findings.length, 0);
    assert.deepEqual({ files: res.summary.filesAudited, tokens: res.summary.tokensAudited, cookies: res.summary.cookiesAudited }, { files: 1, tokens: 2, cookies: 2 });
  }));

  it('rules 1-3: flags alg:none/empty-sig, jku/x5u remote URL, and embedded jwk/x5c as BLOCKED', () => withTempDir((dir) => {
    const algNone = makeJwt({ alg: 'None' }, { iss: 'a', aud: 'b', iat: 1, exp: 100 }, '');
    const remoteJku = makeJwt({ alg: 'RS256', jku: 'https://evil.example/jwks.json' }, { iss: 'a', aud: 'b', iat: 1, exp: 100 });
    const embeddedJwk = makeJwt({ alg: 'RS256', jwk: { kty: 'RSA', n: 'x', e: 'AQAB' } }, { iss: 'a', aud: 'b', iat: 1, exp: 100 });
    write(dir, 'tokens.jwt', [algNone, remoteJku, embeddedJwk].join('\n'));
    const res = auditTarget(dir);
    assert.equal(res.status, 'BLOCKED');
    const rules = new Set(res.findings.map((f) => f.rule));
    for (const r of ['auth-bypass:jwt-alg-none', 'auth-bypass:jwt-remote-header-url', 'auth-bypass:jwt-embedded-jwk']) assert.ok(rules.has(r));
    assert.equal(res.summary.blocking, 3);
  }));

  it('rule 4: missing exp is BLOCKED; long TTL and missing iss/aud are ADVISORY', () => withTempDir((dir) => {
    const blocked = auditTarget(write(dir, 'noexp.jwt', makeJwt({ alg: 'EdDSA' }, { iss: 'a', aud: 'b', iat: 100 })));
    assert.equal(blocked.status, 'BLOCKED');
    assert.equal(blocked.findings[0].rule, 'auth-bypass:jwt-missing-claims-or-ttl');
    assert.equal(blocked.findings[0].severity, 'BLOCKING');

    const advisory = auditTarget(write(dir, 'long.jwt', makeJwt({ alg: 'EdDSA' }, { sub: 'u1', iat: 1000, exp: 1000 + 90000 })));
    assert.equal(advisory.status, 'ADVISORY');
    assert.equal(advisory.summary.blocking, 0);
    assert.equal(advisory.summary.advisory, 2);
    assert.ok(advisory.findings.every((f) => f.rule === 'auth-bypass:jwt-missing-claims-or-ttl'));
  }));

  it('rule 5: flags weak HMAC secrets (<32 bytes or default literal); quiet on strong 32+ byte secret', () => withTempDir((dir) => {
    write(dir, 'weak-jwt.json', JSON.stringify({ alg: 'HS256', secret: 'short-key' }));
    write(dir, 'default-jwt.json', JSON.stringify({ alg: 'HS512', signingSecret: 'changeme-dev-secret-padding-0000000000' }));
    const bad = auditTarget(dir);
    assert.equal(bad.status, 'BLOCKED');
    assert.equal(bad.findings.filter((f) => f.rule === 'security:jwt-weak-secret').length, 2);

    const strongDir = path.join(dir, 'strong');
    write(strongDir, 'jwt-config.json', JSON.stringify({ alg: 'HS256', signingSecret: 'K8xP2vQ9mR4nT7wY1zB5cF6hJ3kL0pS8uV2xZ9aC4dE7' }));
    assert.equal(auditTarget(strongDir).status, 'PASSED');
  }));

  it('rules 6-7: flags missing HttpOnly/Secure/SameSite and SameSite=None without Secure in HAR & config', () => withTempDir((dir) => {
    write(dir, 'capture.har', JSON.stringify({
      log: { entries: [{ response: { headers: [{ name: 'Set-Cookie', value: 'session_id=abc; Path=/' }, { name: 'Set-Cookie', value: 'prefs=1; SameSite=None; Path=/' }] } }] },
    }));
    write(dir, 'session-cfg.json', JSON.stringify({ cookie: { name: 'auth', httpOnly: false, secure: false, sameSite: 'None' } }));
    const res = auditTarget(dir);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.findings.filter((f) => f.rule === 'web-headers:cookie-missing-flags').length, 2);
    assert.equal(res.findings.filter((f) => f.rule === 'web-headers:cookie-samesite-none-insecure').length, 2);
  }));
});

describe('jwt-session-auditor: honesty, DSSE & CLI smoke', () => {
  it('returns NOT CHECKED for empty directory and ignores unrelated files', () => withTempDir((dir) => {
    assert.equal(auditTarget(dir).status, 'NOT CHECKED');
    write(dir, 'README.md', '# hello');
    assert.equal(auditTarget(dir).status, 'NOT CHECKED');
  }));

  it('CLI supports json/md/sarif, --out, --strict exit codes, and Ed25519 DSSE signing/verification', () => withTempDir((dir) => {
    const { publicKey, privateKey } = genKeys();
    const keyPath = write(dir, 'ed25519.pem', privateKey);
    const emptyDir = path.join(dir, 'empty');
    fs.mkdirSync(emptyDir, { recursive: true });
    assert.equal(runCli(['--target', emptyDir]).status, 2);

    const okDir = path.join(dir, 'ok'), outJson = path.join(dir, 'out.json');
    write(okDir, 'session.json', JSON.stringify({ tokens: [HARDENED_JWT], cookie: { httpOnly: true, secure: true, sameSite: 'Strict' } }));
    assert.equal(runCli(['--target', okDir, '--format', 'json', '--out', outJson, '--sign-key', keyPath]).status, 0);
    const parsed = JSON.parse(fs.readFileSync(outJson, 'utf8'));
    assert.equal(parsed.status, 'PASSED');
    const ver = verifyDsse(parsed.dsse, publicKey);
    assert.equal(ver.ok, true);
    assert.equal(ver.statement.predicateType, JWT_AUDIT_PREDICATE_TYPE);
    assert.equal(verifyDsse(signDsse(parsed, privateKey), genKeys().publicKey).ok, false);
    assert.equal(verifyDsse({ ...parsed.dsse, payload: Buffer.from('{}').toString('base64') }, publicKey).ok, false);

    const rMd = runCli(['--target', okDir, '--format', 'md']);
    assert.equal(rMd.status, 0);
    assert.match(rMd.stdout, /Status.*`PASSED`/);
    assert.match(formatMarkdown(parsed), /GateTest JWT & Session Hardening Audit/);
    const rSarif = runCli(['--target', okDir, '--format', 'sarif']);
    assert.equal(rSarif.status, 0);
    assert.equal(JSON.parse(rSarif.stdout).version, '2.1.0');
    assert.equal(formatSarif(parsed).runs[0].tool.driver.rules.length, 7);

    const advFile = write(dir, 'adv.jwt', makeJwt({ alg: 'EdDSA' }, { sub: 'u', iat: 1, exp: 100 }));
    assert.equal(runCli(['--target', advFile]).status, 0);
    assert.equal(runCli(['--target', advFile, '--strict']).status, 1);
    assert.equal(runCli(['--target', write(dir, 'bad.jwt', makeJwt({ alg: 'none' }, { iss: 'a', aud: 'b', iat: 1, exp: 100 }, ''))]).status, 1);
  }));
});
