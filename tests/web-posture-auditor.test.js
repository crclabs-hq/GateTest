'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  auditSecurityHeaders,
  auditCookies,
  auditCorsPolicy,
  auditTlsPosture,
  auditExposedArtifacts,
  evaluateWebPosture,
  renderWebPostureMarkdown,
  collectPassiveSnapshot,
} = require('../src/core/web-posture-auditor');

const REQUIRED_FRAMEWORKS = ['OWASP-ASVS', 'SOC2', 'ISO27001', 'PCI-DSS-4.0', 'EU-CRA'];
const FIXED_NOW = '2026-11-28T00:00:00Z';

function hardenedHeaders(extra = {}) {
  return {
    'Strict-Transport-Security': 'max-age=31536000; includeSubDomains; preload',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'nonce-abc123'; object-src 'none'; frame-ancestors 'none'",
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cache-Control': 'private, no-store',
    Server: 'cloudflare',
    ...extra,
  };
}

function assertAllComplianceControls(findings) {
  assert.ok(findings.length > 0, 'expected at least one finding for compliance assertion');
  for (const f of findings) {
    assert.ok(f.controls && typeof f.controls === 'object', `${f.ruleId} missing controls`);
    for (const fw of REQUIRED_FRAMEWORKS) {
      assert.ok(typeof f.controls[fw] === 'string' && f.controls[fw].length > 0, `${f.ruleId} missing ${fw} control`);
    }
  }
}

test('Domain 1 (Headers) positive & negative control pairs', () => {
  const passRes = auditSecurityHeaders(hardenedHeaders(), { isAuthEndpoint: true });
  assert.equal(passRes.verdict, 'PASSED');
  assert.deepEqual(passRes.findings, []);

  const weakRes = auditSecurityHeaders({
    'Strict-Transport-Security': 'max-age=86400',
    'Content-Security-Policy': "default-src *; script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    'Cache-Control': 'public, max-age=3600',
    Server: 'nginx/1.24.0',
    'X-Powered-By': 'Express',
    'X-AspNet-Version': '4.0.30319',
  }, { isAuthEndpoint: true });

  assert.equal(weakRes.verdict, 'BLOCKED');
  const ids = new Set(weakRes.findings.map((f) => f.ruleId));
  assert.ok(ids.has('security:posture-hsts-short-max-age'));
  assert.ok(ids.has('security:posture-csp-unsafe-eval'));
  assert.ok(ids.has('security:posture-csp-unsafe-inline-script'));
  assert.ok(ids.has('security:posture-csp-wildcard-source'));
  assert.ok(ids.has('security:posture-x-content-type-options-missing'));
  assert.ok(ids.has('security:posture-clickjacking-protection-missing'));
  assert.ok(ids.has('security:posture-referrer-policy-weak'));
  assert.ok(ids.has('security:posture-permissions-policy-missing'));
  assert.ok(ids.has('security:posture-auth-cache-control-missing-no-store'));
  assert.ok(ids.has('security:posture-server-version-disclosure'));
  assert.ok(ids.has('security:posture-disclosure-x-powered-by'));
  assert.ok(ids.has('security:posture-disclosure-x-aspnet-version'));
  assertAllComplianceControls(weakRes.findings);

  const missingCore = auditSecurityHeaders({});
  assert.equal(missingCore.verdict, 'BLOCKED');
  assert.ok(missingCore.findings.some((f) => f.ruleId === 'security:posture-hsts-missing'));
  assert.ok(missingCore.findings.some((f) => f.ruleId === 'security:posture-csp-missing'));
});

test('Domain 2 (Cookies) positive & negative control pairs', () => {
  const passCookies = auditCookies([
    '__Host-session=opaque123; Path=/; Secure; HttpOnly; SameSite=Strict',
    'wordpress_logged_in_abc=val; Path=/; Secure; HttpOnly; SameSite=Lax',
  ]);
  assert.equal(passCookies.verdict, 'PASSED');
  assert.equal(passCookies.cookiesEvaluated, 2);
  assert.deepEqual(passCookies.findings, []);

  const badCookies = auditCookies([
    'connect.sid=rawtoken; Path=/',
    '__Host-auth_token=xyz; Path=/app; Domain=example.com; HttpOnly; SameSite=None',
  ]);
  assert.equal(badCookies.verdict, 'BLOCKED');
  const ids = new Set(badCookies.findings.map((f) => f.ruleId));
  assert.ok(ids.has('security:posture-cookie-missing-httponly'));
  assert.ok(ids.has('security:posture-cookie-missing-secure'));
  assert.ok(ids.has('security:posture-cookie-weak-samesite'));
  assert.ok(ids.has('security:posture-cookie-host-prefix-violation'));
  assertAllComplianceControls(badCookies.findings);
});

test('Domain 3 (CORS) positive & negative control pairs', () => {
  const allowlisted = auditCorsPolicy(
    { 'Access-Control-Allow-Origin': 'https://app.example.com', 'Access-Control-Allow-Credentials': 'true' },
    'https://app.example.com',
    { allowedOrigins: ['https://app.example.com'] },
  );
  assert.equal(allowlisted.verdict, 'PASSED');

  const noCors = auditCorsPolicy({}, 'https://evil.example');
  assert.equal(noCors.verdict, 'PASSED');

  const reflected = auditCorsPolicy(
    { 'Access-Control-Allow-Origin': 'https://attacker.example', 'Access-Control-Allow-Credentials': 'true' },
    'https://attacker.example',
  );
  assert.equal(reflected.verdict, 'BLOCKED');
  assert.equal(reflected.findings[0].ruleId, 'security:posture-cors-reflected-origin-credentials');
  assertAllComplianceControls(reflected.findings);

  const nullCreds = auditCorsPolicy(
    { 'Access-Control-Allow-Origin': 'null', 'Access-Control-Allow-Credentials': 'true' },
    'null',
  );
  assert.equal(nullCreds.verdict, 'BLOCKED');
  assert.equal(nullCreds.findings[0].ruleId, 'security:posture-cors-null-origin-credentials');

  const wildcardCreds = auditCorsPolicy(
    { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Credentials': 'true' },
    'https://any.example',
  );
  assert.equal(wildcardCreds.verdict, 'BLOCKED');
  assert.equal(wildcardCreds.findings[0].ruleId, 'security:posture-cors-wildcard-credentials');
});

test('Domain 4 (TLS Posture) positive & negative control pairs', () => {
  const strongTls = auditTlsPosture({
    protocol: 'TLSv1.3',
    validTo: '2027-06-01T00:00:00Z',
    httpRedirectsToHttps: true,
    certValid: true,
    now: FIXED_NOW,
  });
  assert.equal(strongTls.verdict, 'PASSED');
  assert.ok(strongTls.daysRemaining > 180);

  const expiringSoon = auditTlsPosture({
    protocol: 'TLSv1.2',
    validTo: '2026-12-10T00:00:00Z',
    httpRedirectsToHttps: true,
    now: FIXED_NOW,
  });
  assert.equal(expiringSoon.verdict, 'ADVISORY');
  assert.equal(expiringSoon.findings[0].ruleId, 'security:posture-tls-cert-expiring-soon');
  assertAllComplianceControls(expiringSoon.findings);

  const brokenTls = auditTlsPosture({
    protocol: 'TLSv1.1',
    validTo: '2026-10-01T00:00:00Z',
    httpRedirectsToHttps: false,
    now: FIXED_NOW,
  });
  assert.equal(brokenTls.verdict, 'BLOCKED');
  const ids = new Set(brokenTls.findings.map((f) => f.ruleId));
  assert.ok(ids.has('security:posture-tls-weak-protocol'));
  assert.ok(ids.has('security:posture-tls-cert-expired'));
  assert.ok(ids.has('security:posture-tls-no-https-redirect'));
  assertAllComplianceControls(brokenTls.findings);
});

test('Domain 5 (Exposed Artifacts) positive & negative control pairs for Non-WP & WordPress', () => {
  // Positive control: Next.js/Express SPA soft-404 HTML fallback & locked-down WP paths
  const cleanProbes = auditExposedArtifacts([
    { path: '/.env', status: 200, contentType: 'text/html; charset=utf-8', bodySnippet: '<!DOCTYPE html><html><body>Not Found</body></html>' },
    { path: '/.git/HEAD', status: 404, contentType: 'text/plain', bodySnippet: 'Not Found' },
    { path: '/config.json', status: 403, contentType: 'text/plain', bodySnippet: 'Forbidden' },
    { path: '/static/app.js.map', status: 404, contentType: 'text/plain', bodySnippet: '' },
    { path: '/wp-config.php.bak', status: 404, contentType: 'text/plain', bodySnippet: '' },
    { path: '/wp-content/debug.log', status: 403, contentType: 'text/plain', bodySnippet: '' },
    { path: '/xmlrpc.php', status: 403, contentType: 'text/plain', bodySnippet: 'Forbidden' },
    { path: '/readme.html', status: 404, contentType: 'text/plain', bodySnippet: '' },
    { path: '/wp-json/wp/v2/users', status: 401, contentType: 'application/json', bodySnippet: '{"code":"rest_not_logged_in"}' },
  ]);
  assert.equal(cleanProbes.verdict, 'PASSED');
  assert.deepEqual(cleanProbes.findings, []);

  // Negative control A: Non-WordPress Next.js/Express/API site exposures
  const nonWpExposed = auditExposedArtifacts([
    { path: '/.env', status: 200, contentType: 'text/plain', bodySnippet: 'DATABASE_URL=postgres://user:pass@host/db\n' },
    { path: '/.git/HEAD', status: 200, contentType: 'text/plain', bodySnippet: 'ref: refs/heads/main\n' },
    { path: '/config.json', status: 200, contentType: 'application/json', bodySnippet: '{"apiKey":"redacted","env":"prod"}' },
    { path: '/_next/static/chunks/main.js.map', status: 200, contentType: 'application/json', bodySnippet: '{"version":3,"mappings":"AAAA"}' },
    { path: '/uploads/', status: 200, contentType: 'text/html', bodySnippet: '<html><head><title>Index of /uploads/</title></head></html>' },
  ]);
  assert.equal(nonWpExposed.verdict, 'BLOCKED');
  const nonWpIds = new Set(nonWpExposed.findings.map((f) => f.ruleId));
  assert.ok(nonWpIds.has('security:posture-exposed-env-file'));
  assert.ok(nonWpIds.has('security:posture-exposed-git-metadata'));
  assert.ok(nonWpIds.has('security:posture-exposed-config-json'));
  assert.ok(nonWpIds.has('security:posture-exposed-source-map'));
  assert.ok(nonWpIds.has('security:posture-exposed-directory-index'));
  assertAllComplianceControls(nonWpExposed.findings);

  // Negative control B: WordPress site exposures
  const wpExposed = auditExposedArtifacts([
    { path: '/wp-config.php.bak', status: 200, contentType: 'application/octet-stream', bodySnippet: "<?php define('DB_NAME', 'prod_wp');" },
    { path: '/wp-content/debug.log', status: 200, contentType: 'text/plain', bodySnippet: '[28-Nov-2026] PHP Fatal error: Uncaught Error' },
    { path: '/xmlrpc.php', status: 405, contentType: 'text/plain', bodySnippet: 'XML-RPC server accepts POST requests only.' },
    { path: '/readme.html', status: 200, contentType: 'text/html', bodySnippet: '<html><title>WordPress ReadMe</title></html>' },
    { path: '/wp-json/wp/v2/users', status: 200, contentType: 'application/json', bodySnippet: '[{"id":1,"name":"admin","slug":"admin"}]' },
  ]);
  assert.equal(wpExposed.verdict, 'BLOCKED');
  const wpIds = new Set(wpExposed.findings.map((f) => f.ruleId));
  assert.ok(wpIds.has('security:posture-wp-exposed-config-backup'));
  assert.ok(wpIds.has('security:posture-wp-exposed-debug-log'));
  assert.ok(wpIds.has('security:posture-wp-xmlrpc-enabled'));
  assert.ok(wpIds.has('security:posture-wp-readme-exposed'));
  assert.ok(wpIds.has('security:posture-wp-user-enumeration'));
  assertAllComplianceControls(wpExposed.findings);
});

test('Ownership fail-closed controls (evaluateWebPosture & collectPassiveSnapshot)', async () => {
  // Unverified live target must fail closed with NOT CHECKED
  const refused = evaluateWebPosture({
    target: 'https://unverified.example.com',
    headers: hardenedHeaders(),
  });
  assert.equal(refused.verdict, 'NOT CHECKED');
  assert.equal(refused.reason, 'ownership_not_verified');
  assert.equal(refused.ownershipVerified, false);

  const mdRefused = renderWebPostureMarkdown(refused);
  assert.ok(mdRefused.includes('NOT CHECKED'));
  assert.ok(mdRefused.includes('ownership_not_verified'));

  // Live collector refuses when ownershipVerified !== true (zero network calls)
  let called = false;
  const liveRefused = await collectPassiveSnapshot('https://example.com', {
    ownershipVerified: false,
    requestFn: async () => { called = true; return { ok: true }; },
  });
  assert.equal(liveRefused.ok, false);
  assert.equal(liveRefused.verdict, 'NOT CHECKED');
  assert.equal(called, false);

  // Live collector refuses non-HTTPS and SSRF/private targets via target-ownership-guard
  const httpRefused = await collectPassiveSnapshot('http://example.com', { ownershipVerified: true });
  assert.equal(httpRefused.ok, false);
  assert.equal(httpRefused.reason, 'https_required_for_live_audit');

  const imdsRefused = await collectPassiveSnapshot('https://169.254.169.254/latest', {
    ownershipVerified: true,
    expectedChallengeToken: '0123456789abcdef0123456789abcdef',
  });
  assert.equal(imdsRefused.ok, false);
  assert.equal(imdsRefused.verdict, 'NOT CHECKED');

  // Verified live collector succeeds with injected read-only transport & mocked DNS/proof
  const liveOk = await collectPassiveSnapshot('https://verified.example.com', {
    ownershipVerified: true,
    expectedChallengeToken: 'token-verified-1234567890abcdef',
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    suppliedProofText: 'gatetest-verify=token-verified-1234567890abcdef',
    probePaths: ['/.env'],
    requestFn: async (urlObj, method) => {
      if (urlObj.protocol === 'http:' && method === 'HEAD') {
        return { ok: true, status: 301, headers: { location: 'https://verified.example.com/' }, bodySnippet: '' };
      }
      if (urlObj.pathname === '/.env') {
        return { ok: true, status: 404, headers: { 'content-type': 'text/plain' }, bodySnippet: 'Not Found' };
      }
      return {
        ok: true, status: 200,
        headers: { ...hardenedHeaders(), 'set-cookie': ['__Host-sid=ok; Path=/; Secure; HttpOnly; SameSite=Strict'] },
        bodySnippet: '<html>ok</html>',
        tls: { protocol: 'TLSv1.3', validTo: '2027-10-01T00:00:00Z' },
      };
    },
  });
  assert.equal(liveOk.ok, true);
  const liveReport = evaluateWebPosture(liveOk.snapshot, { now: FIXED_NOW });
  assert.equal(liveReport.verdict, 'PASSED');
});

test('End-to-end offline-snapshot evaluation, compliance rollup & Markdown rendering', () => {
  // Hardened Next.js / Express API snapshot -> PASSED
  const cleanApi = evaluateWebPosture({
    target: 'https://api.acme-app.example',
    isAuthEndpoint: true,
    headers: {
      ...hardenedHeaders(),
      'Set-Cookie': ['__Host-session=tok; Path=/; Secure; HttpOnly; SameSite=Strict'],
    },
    requestOrigin: 'https://untrusted.example',
    tls: { protocol: 'TLSv1.3', validTo: '2027-08-01T00:00:00Z', httpRedirectsToHttps: true },
    probeResponses: [{ path: '/.env', status: 404, contentType: 'text/plain', bodySnippet: '' }],
  }, { mode: 'offline-snapshot', now: FIXED_NOW });

  assert.equal(cleanApi.verdict, 'PASSED');
  assert.equal(cleanApi.summary.total, 0);
  assert.equal(cleanApi.summary.checkedDomains, 5);
  assert.equal(cleanApi.summary.passedDomains, 5);
  const cleanMd = renderWebPostureMarkdown(cleanApi);
  assert.ok(cleanMd.includes('No posture findings detected'));

  // Vulnerable WordPress snapshot -> BLOCKED + all 5 compliance frameworks populated + Markdown output
  const vulnWp = evaluateWebPosture({
    target: 'https://shop.wp-client.example',
    ownershipVerified: true,
    headers: {
      'Content-Security-Policy': "default-src 'self'",
      'X-Powered-By': 'PHP/8.1.2',
      'Access-Control-Allow-Origin': 'https://attacker.example',
      'Access-Control-Allow-Credentials': 'true',
      'Set-Cookie': ['wordpress_logged_in_1=abc; Path=/'],
    },
    requestOrigin: 'https://attacker.example',
    tls: { protocol: 'TLSv1.0', validTo: '2026-01-01T00:00:00Z', httpRedirectsToHttps: false },
    probeResponses: [
      { path: '/wp-config.php.bak', status: 200, contentType: 'text/plain', bodySnippet: "define('DB_PASSWORD', 'secret');" },
      { path: '/wp-json/wp/v2/users', status: 200, contentType: 'application/json', bodySnippet: '[{"id":1,"slug":"admin"}]' },
    ],
  }, { now: FIXED_NOW });

  assert.equal(vulnWp.verdict, 'BLOCKED');
  assert.ok(vulnWp.summary.blocked >= 5);
  assert.ok(vulnWp.summary.advisory >= 2);
  assertAllComplianceControls(vulnWp.findings);
  for (const fw of REQUIRED_FRAMEWORKS) {
    assert.ok(Object.keys(vulnWp.compliance[fw]).length > 0, `expected ${fw} compliance rollup entries`);
  }
  const md = renderWebPostureMarkdown(vulnWp);
  assert.ok(md.includes('# Web & API Security Posture Audit'));
  assert.ok(md.includes('https://shop.wp-client.example'));
  assert.ok(md.includes('`BLOCKED`'));
  assert.ok(md.includes('OWASP-ASVS'));
  assert.ok(md.includes('PCI-DSS-4.0'));
  assert.ok(md.includes('EU-CRA'));
  assert.ok(md.includes('security:posture-wp-exposed-config-backup'));
});
