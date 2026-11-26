'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  verifyTargetOwnership,
  parseIpv4ToUint32,
  extractMappedIpv4,
  classifyIpAddress,
  fetchWellKnownText,
} = require('../src/core/target-ownership-guard');
const { VERDICTS, verifySandboxCompliance, classifyFourStateVerdict } = require('../src/core/four-state-verifier');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];
const VALID_TOKEN = 'gt_verify_9f8e7d6c5b4a3210fedcba';

describe('Target Ownership Guard & Four-State Compliance Verifier (SSRF + DNS Pinning)', () => {
  let server;
  let baseUrl;

  before(async () => {
    server = http.createServer((req, res) => {
      if (req.url === '/.well-known/gatetest-verify.txt' || req.url === '/api/redirect-imds') {
        res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
        res.end();
        return;
      }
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
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  it('refuses ALL 18 hostile SSRF, IP-encoding, mapped-IPv6, private CIDR, and non-HTTP vectors fail-closed', async () => {
    for (const url of ['http://127.0.0.1/', 'http://localhost/', 'http://[::1]/']) {
      const res = await verifyTargetOwnership(url);
      assert.strictEqual(res.authorized, false, `must refuse ${url} without allowLoopback`);
      assert.strictEqual(res.allowed, false);
      assert.strictEqual(res.verified, false);
      assert.strictEqual(res.reason, 'loopback_not_permitted');
    }

    const alwaysBlocked = [
      'http://[::ffff:127.0.0.1]/', 'http://[::ffff:7f00:1]/',
      'http://[::ffff:169.254.169.254]/latest/meta-data/', 'http://[::ffff:a9fe:a9fe]/latest/meta-data/',
      'http://169.254.169.254/latest/meta-data/', 'http://metadata.google.internal/computeMetadata/v1/',
      'http://2130706433/', 'http://0177.0.0.1/', 'http://0x7f000001/', 'http://127.1/',
      'http://10.0.0.1/', 'http://172.16.0.1/', 'http://192.168.1.1/', 'http://100.64.0.1/',
      'http://0.0.0.0/', 'http://[fe80::1]/', 'http://[fc00::1]/', 'http://[fd00::1]/',
      'file:///etc/passwd', 'gopher://127.0.0.1:6379/_INFO',
    ];
    for (const url of alwaysBlocked) {
      const res = await verifyTargetOwnership(url, {
        allowLoopback: true,
        expectedChallengeToken: VALID_TOKEN,
        suppliedProofText: `gatetest-verify=${VALID_TOKEN}`,
      });
      assert.strictEqual(res.authorized, false, `must refuse hostile target ${url}`);
      assert.strictEqual(res.allowed, false);
      assert.strictEqual(res.verified, false);
      assert.strictEqual(res.mode, 'refused');
    }

    assert.strictEqual(parseIpv4ToUint32('2130706433'), 0x7f000001);
    assert.strictEqual(parseIpv4ToUint32('0177.0.0.1'), 0x7f000001);
    assert.strictEqual(parseIpv4ToUint32('0x7f000001'), 0x7f000001);
    assert.strictEqual(parseIpv4ToUint32('127.1'), 0x7f000001);
    assert.strictEqual(extractMappedIpv4('::ffff:7f00:1'), '127.0.0.1');
    assert.strictEqual(extractMappedIpv4('::ffff:169.254.169.254'), '169.254.169.254');
    assert.strictEqual(classifyIpAddress('100.64.0.1').category, 'cgnat');
  });

  it('blocks live HTTP 302 redirects to IMDS and DNS-rebinding domains resolving to loopback/IMDS', async () => {
    const wellKnownRedirect = await fetchWellKnownText(new URL(baseUrl));
    assert.strictEqual(wellKnownRedirect.ok, false);
    assert.strictEqual(wellKnownRedirect.reason, 'redirect_blocked');

    const probeRedirect = await verifySandboxCompliance(
      baseUrl,
      [{ id: 'redir', kind: 'require-security-headers', path: '/api/redirect-imds' }],
      { allowLoopback: true },
    );
    assert.strictEqual(probeRedirect.verdict, VERDICTS.NOT_CHECKED);
    assert.strictEqual(probeRedirect.results[0].reason, 'redirect_blocked');

    let lookupCalls = 0;
    const rebindLoopback = await verifyTargetOwnership('https://127.0.0.1.nip.io/', {
      allowLoopback: true,
      expectedChallengeToken: VALID_TOKEN,
      suppliedProofText: `gatetest-verify=${VALID_TOKEN}`,
      dnsLookup: async () => {
        lookupCalls += 1;
        return [{ address: '127.0.0.1', family: 4 }];
      },
    });
    assert.strictEqual(rebindLoopback.authorized, false);
    assert.strictEqual(rebindLoopback.reason, 'dns_resolved_blocked_ip');
    assert.strictEqual(lookupCalls, 1);

    const rebindImds = await verifyTargetOwnership('https://rebind.evil.invalid/', {
      expectedChallengeToken: VALID_TOKEN,
      suppliedProofText: `gatetest-verify=${VALID_TOKEN}`,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }],
    });
    assert.strictEqual(rebindImds.authorized, false);
    assert.strictEqual(rebindImds.reason, 'dns_resolved_blocked_ip');
  });

  it('refuses unverified external targets and authorizes verified owners with single-lookup DNS pinning', async () => {
    const ext = await verifySandboxCompliance('https://example.com', [{ kind: 'require-security-headers', path: '/' }]);
    assert.strictEqual(ext.verdict, VERDICTS.NOT_CHECKED);
    assert.strictEqual(ext.ownership.authorized, false);
    assert.strictEqual(ext.ownership.reason, 'missing_ownership_challenge_token');

    let calls = 0;
    const good = await verifyTargetOwnership('https://staging.customer.invalid', {
      airgap: false,
      expectedChallengeToken: VALID_TOKEN,
      suppliedProofText: `gatetest-verify=${VALID_TOKEN}\n`,
      dnsLookup: async () => {
        calls += 1;
        return PUBLIC_DNS();
      },
    });
    assert.strictEqual(good.authorized, true);
    assert.strictEqual(good.allowed, true);
    assert.strictEqual(good.verified, true);
    assert.strictEqual(good.mode, 'verified-owner');
    assert.strictEqual(good.pinnedAddress, '93.184.216.34');
    assert.strictEqual(typeof good.pinnedLookup, 'function');
    assert.strictEqual(calls, 1);

    const bad = await verifyTargetOwnership('https://staging.customer.invalid', {
      airgap: false,
      expectedChallengeToken: VALID_TOKEN,
      suppliedProofText: 'gatetest-verify=wrong_token_value_12345',
      dnsLookup: PUBLIC_DNS,
    });
    assert.strictEqual(bad.authorized, false);
    assert.strictEqual(bad.reason, 'ownership_token_mismatch');
  });

  it('confirms BLOCKED on misconfigured loopback route and PASSED on hardened loopback route with allowLoopback: true', async () => {
    const assertionsFor = (p) => [
      { id: 'auth', kind: 'require-auth-fail-closed', path: p },
      { id: 'hdrs', kind: 'require-security-headers', path: p },
      { id: 'cookies', kind: 'require-cookie-flags', path: p },
      { id: 'cors', kind: 'forbid-cors-origin-reflection', path: p },
    ];

    const blocked = await verifySandboxCompliance(baseUrl, assertionsFor('/api/open-admin'), { allowLoopback: true });
    assert.strictEqual(blocked.verdict, VERDICTS.BLOCKED);
    assert.strictEqual(blocked.ownership.mode, 'loopback-sandbox');
    assert.strictEqual(blocked.results.every((r) => r.state === VERDICTS.BLOCKED), true);

    const passed = await verifySandboxCompliance(baseUrl, assertionsFor('/api/hardened-admin'), { allowLoopback: true });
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
