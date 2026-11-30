'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { WEBHOOK_OAUTH_PREDICATE_TYPE, auditWebhookOauth, toSarif, renderMarkdown, signWebhookOauthReport, verifyWebhookOauthEnvelope } = require('../src/core/webhook-oauth-auditor');

const CLI = path.join(__dirname, '..', 'bin', 'gatetest-webhook-audit.js');
const mkTmp = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
const writeJson = (p, obj) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, `${JSON.stringify(obj, null, 2)}\n`, 'utf8'); };
const genEd25519 = () => crypto.generateKeyPairSync('ed25519', { publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });

const HARDENED_OAUTH = {
  redirect_uris: ['https://app.example.com/oauth/callback'],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  code_challenge_methods_supported: ['S256'],
  id_token_signing_alg_values_supported: ['RS256', 'ES256'],
  jwks_uri: 'https://auth.example.com/.well-known/jwks.json',
};
const HARDENED_WEBHOOK = {
  webhooks: [{ id: 'billing-events', url: 'https://hooks.example.com/v1/events', verifySignature: true, signatureHeader: 'X-GateTest-Signature-256', signingAlgorithm: 'hmac-sha256', timestampHeader: 'X-GateTest-Timestamp', toleranceSeconds: 300 }],
};

describe('webhook-oauth-auditor control pairs & four-state honesty', () => {
  it('hardened OAuth2 PKCE S256 + HTTPS HMAC-SHA256 webhook with replay tolerance -> PASSED', () => {
    const dir = mkTmp('gt-wo-pass-');
    try {
      writeJson(path.join(dir, '.well-known', 'openid-configuration.json'), HARDENED_OAUTH);
      writeJson(path.join(dir, 'webhooks.json'), HARDENED_WEBHOOK);
      const r1 = auditWebhookOauth({ dir }); const r2 = auditWebhookOauth({ dir });
      assert.equal(r1.verdict, 'PASSED'); assert.equal(r1.exitCode, 0);
      assert.equal(r1.summary.filesInspected, 2); assert.equal(r1.findings.length, 0);
      assert.equal(r1.configDigest, r2.configDigest);
      assert.match(renderMarkdown(r1), /`PASSED`/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('blocks wildcard/HTTP/JS redirect URIs, implicit/ROPC grants, alg:none/HS256 mix, and unsigned/HTTP webhooks', () => {
    const dir = mkTmp('gt-wo-block-');
    try {
      writeJson(path.join(dir, 'oauth-client.json'), {
        redirect_uris: ['https://*.example.com/cb', 'http://app.example.com/cb', 'javascript:alert(1)'],
        grant_types: ['implicit', 'password'], response_types: ['token'],
        id_token_signing_alg_values_supported: ['none', 'RS256', 'HS256'],
        jwks_uri: 'https://auth.example.com/jwks.json',
      });
      writeJson(path.join(dir, 'webhook-config.json'), {
        webhooks: [
          { id: 'cleartext', url: 'http://hooks.example.com/in', signatureHeader: 'X-Sig', signingAlgorithm: 'hmac-sha256', toleranceSeconds: 60 },
          { id: 'unsigned', url: 'https://hooks.example.com/in2', verifySignature: false },
          { id: 'weak-alg', url: 'https://hooks.example.com/in3', signatureHeader: 'X-Sig', signingAlgorithm: 'hmac-sha1' },
        ],
      });
      const r = auditWebhookOauth({ dir });
      assert.equal(r.verdict, 'BLOCKED'); assert.equal(r.exitCode, 1);
      const ids = new Set(r.findings.map((f) => f.ruleId));
      for (const expected of ['auth-bypass:oauth-wildcard-or-http-redirect-uri', 'auth-bypass:oauth-implicit-or-ropc-grant', 'auth-bypass:oidc-weak-signing-alg', 'webhook-payload:unsigned-or-cleartext-endpoint']) {
        assert.ok(ids.has(expected), expected);
      }
      const sarif = toSarif(r);
      assert.equal(sarif.version, '2.1.0');
      assert.equal(sarif.runs[0].results.length, r.findings.length);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('signed webhook without replay window -> ADVISORY (exitCode 0)', () => {
    const dir = mkTmp('gt-wo-adv-');
    try {
      writeJson(path.join(dir, 'webhooks.json'), { webhooks: [{ id: 'no-replay', url: 'https://hooks.example.com/events', signatureHeader: 'X-Sig', signingAlgorithm: 'ed25519' }] });
      const r = auditWebhookOauth({ dir });
      assert.equal(r.verdict, 'ADVISORY'); assert.equal(r.exitCode, 0);
      assert.deepEqual(r.findings.map((f) => f.ruleId), ['webhook-payload:missing-replay-window']);
      assert.equal(toSarif(r).runs[0].results[0].level, 'warning');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('empty dir, malformed JSON, and symlinked configs fail closed -> NOT CHECKED (exitCode 2)', () => {
    const dir = mkTmp('gt-wo-nc-');
    try {
      assert.equal(auditWebhookOauth({ dir }).verdict, 'NOT CHECKED');
      fs.writeFileSync(path.join(dir, 'oauth.json'), '{not-valid-json', 'utf8');
      const malformed = auditWebhookOauth({ dir });
      assert.equal(malformed.verdict, 'NOT CHECKED'); assert.equal(malformed.exitCode, 2);
      assert.equal(malformed.notChecked.length, 1);
      const target = path.join(dir, 'real.json'); const link = path.join(dir, 'webhooks.json');
      writeJson(target, HARDENED_WEBHOOK); fs.symlinkSync(target, link);
      const symRes = auditWebhookOauth({ files: [link] });
      assert.equal(symRes.verdict, 'NOT CHECKED'); assert.equal(symRes.notChecked[0].reason, 'symlink-rejected');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('Ed25519 DSSE v1 sign, offline verify, tamper & wrong-key rejection, and CLI exit codes 0/1/2', () => {
    const dir = mkTmp('gt-wo-cli-');
    try {
      const kp = genEd25519(); const other = genEd25519();
      const privPath = path.join(dir, 'priv.pem'); const pubPath = path.join(dir, 'pub.pem');
      const envPath = path.join(dir, 'out.dsse.json'); const sarifPath = path.join(dir, 'out.sarif.json');
      const cfgPath = path.join(dir, 'oauth.json');
      fs.writeFileSync(privPath, kp.privateKey, 'utf8'); fs.writeFileSync(pubPath, kp.publicKey, 'utf8');
      writeJson(cfgPath, HARDENED_OAUTH);
      const report = auditWebhookOauth({ files: [cfgPath] });
      const env = signWebhookOauthReport(report, kp.privateKey);
      const ok = verifyWebhookOauthEnvelope(env, kp.publicKey);
      assert.equal(ok.verified, true); assert.equal(ok.statement.predicateType, WEBHOOK_OAUTH_PREDICATE_TYPE);
      assert.equal(verifyWebhookOauthEnvelope(env, other.publicKey).verified, false);
      const tampered = { ...env, payload: Buffer.from(JSON.stringify({ tampered: true })).toString('base64') };
      assert.equal(verifyWebhookOauthEnvelope(tampered, kp.publicKey).verified, false);
      const runPass = spawnSync(process.execPath, [CLI, '--file', cfgPath, '--sign-key', privPath, '--out', envPath, '--sarif', sarifPath, '--json'], { encoding: 'utf8' });
      assert.equal(runPass.status, 0, runPass.stderr);
      assert.equal(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');
      assert.equal(spawnSync(process.execPath, [CLI, '--verify', envPath, '--pubkey', pubPath, '--json'], { encoding: 'utf8' }).status, 0);
      const badFile = path.join(dir, 'oidc-bad.json');
      writeJson(badFile, { id_token_signing_alg_values_supported: ['none'] });
      assert.equal(spawnSync(process.execPath, [CLI, '--file', badFile], { encoding: 'utf8' }).status, 1);
      assert.equal(spawnSync(process.execPath, [CLI, '--unknown-flag'], { encoding: 'utf8' }).status, 2);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
