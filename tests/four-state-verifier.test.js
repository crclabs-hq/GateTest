'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { verifyTargetOwnership } = require('../src/core/target-ownership-guard');
const { VERDICTS, verifySandboxCompliance, classifyFourStateVerdict } = require('../src/core/four-state-verifier');

describe('Target Ownership Guard & Four-State Compliance Verifier (Wave 3)', () => {
  let server;
  let baseUrl;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/api/open-admin') {
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Set-Cookie': 'sid=abc123; Path=/',
          'Access-Control-Allow-Origin': req.headers.origin || '*',
          'Access-Control-Allow-Credentials': 'true',
        });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.url === '/api/hardened-admin') {
        res.writeHead(401, {
          'Content-Type': 'application/json',
          'Content-Security-Policy': "default-src 'self'",
          'X-Content-Type-Options': 'nosniff',
          'Set-Cookie': 'sid=secure; Path=/; HttpOnly; Secure; SameSite=Strict',
        });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('refuses unverified external targets, cloud metadata IPs, and non-HTTP schemes with NOT_CHECKED', async () => {
    const ext = await verifySandboxCompliance('https://example.com', [{ kind: 'require-security-headers', path: '/' }]);
    assert.strictEqual(ext.verdict, VERDICTS.NOT_CHECKED);
    assert.strictEqual(ext.ownership.authorized, false);
    assert.strictEqual(ext.ownership.reason, 'missing_ownership_challenge_token');

    const meta = await verifyTargetOwnership('http://169.254.169.254/latest/meta-data/', {
      expectedChallengeToken: '0123456789abcdef0123456789abcdef',
      suppliedProofText: 'gatetest-verify=0123456789abcdef0123456789abcdef',
    });
    assert.strictEqual(meta.authorized, false);
    assert.strictEqual(meta.reason, 'blocked_metadata_or_link_local');

    const scheme = await verifyTargetOwnership('file:///etc/passwd');
    assert.strictEqual(scheme.authorized, false);
    assert.ok(scheme.reason.startsWith('disallowed_scheme:'));
  });

  it('authorizes non-loopback targets ONLY when constant-time ownership token matches and airgap is off', async () => {
    const token = 'gt_verify_9f8e7d6c5b4a3210fedcba';
    const good = await verifyTargetOwnership('https://staging.customer.invalid', {
      airgap: false,
      expectedChallengeToken: token,
      suppliedProofText: `gatetest-verify=${token}\n`,
    });
    assert.strictEqual(good.authorized, true);
    assert.strictEqual(good.mode, 'verified-owner');

    const bad = await verifyTargetOwnership('https://staging.customer.invalid', {
      airgap: false,
      expectedChallengeToken: token,
      suppliedProofText: 'gatetest-verify=wrong_token_value_12345',
    });
    assert.strictEqual(bad.authorized, false);
    assert.strictEqual(bad.reason, 'ownership_token_mismatch');
  });

  it('confirms BLOCKED on misconfigured loopback route and PASSED on hardened loopback route', async () => {
    const assertionsFor = (p) => [
      { id: 'auth', kind: 'require-auth-fail-closed', path: p },
      { id: 'hdrs', kind: 'require-security-headers', path: p },
      { id: 'cookies', kind: 'require-cookie-flags', path: p },
      { id: 'cors', kind: 'forbid-cors-origin-reflection', path: p },
    ];

    const blocked = await verifySandboxCompliance(baseUrl, assertionsFor('/api/open-admin'));
    assert.strictEqual(blocked.verdict, VERDICTS.BLOCKED);
    assert.strictEqual(blocked.ownership.mode, 'loopback-sandbox');
    assert.strictEqual(blocked.results.every((r) => r.state === VERDICTS.BLOCKED), true);

    const passed = await verifySandboxCompliance(baseUrl, assertionsFor('/api/hardened-admin'));
    assert.strictEqual(passed.verdict, VERDICTS.PASSED);
    assert.strictEqual(passed.results.every((r) => r.state === VERDICTS.PASSED), true);
  });

  it('classifies unproven static warnings as ADVISORY (never BLOCKED) and proven errors as BLOCKED', () => {
    const adv = classifyFourStateVerdict({
      staticFindings: [{ rule: 'experimental:foo', severity: 'error', standing: 'unproven' }],
      runtimeResults: [{ state: VERDICTS.PASSED }],
      ownershipAuthorized: true,
    });
    assert.strictEqual(adv.verdict, VERDICTS.ADVISORY);
    assert.strictEqual(adv.blockedCount, 0);
    assert.strictEqual(adv.advisoryCount, 1);

    const blk = classifyFourStateVerdict({
      staticFindings: [{ rule: 'cfg-taint:sql', severity: 'error', standing: 'proven' }],
      runtimeResults: [{ state: VERDICTS.PASSED }],
      ownershipAuthorized: true,
    });
    assert.strictEqual(blk.verdict, VERDICTS.BLOCKED);
    assert.strictEqual(blk.blockedCount, 1);
  });
});
