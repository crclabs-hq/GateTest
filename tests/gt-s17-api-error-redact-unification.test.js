'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const canonical = require('../src/core/redact.js');
const webApiError = require('../website/app/lib/api-error.js');
const libApiError = require('../lib/api-error.js');
const { drift, plan } = require('../scripts/sync-lib.js');

const ROOT = path.join(__dirname, '..');
const J = (...parts) => parts.join('');

function captureConsoleError(fn) {
  const orig = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args.join(' '));
  try {
    return { value: fn(), lines };
  } finally {
    console.error = orig;
  }
}

describe('GT-S.17 Stage 2 Control Pair 1: firing controls — secrets in messages, stacks, and Error objects are redacted', () => {
  it('redacts canonical secret shapes across strings, Error.message, Error.stack, and Error objects with zero surviving fragments', () => {
    const synthAnthropic = J('sk', '-ant-', 'api03-', 'Stage2UnifyTestKey0123456789abcd');
    const synthGithub = J('ghp', '_', 'Stage2GitHubToken0123456789abcdef1234');
    const synthGitlab = J('glpat', '-', 'Stage2GitLabToken0123456789ab');
    const synthStripe = J('sk', '_live_', 'Stage2StripeSecret0123456789');
    const synthWebhook = J('whsec', '_', 'Stage2WebhookSecret987654');
    const synthJwt = [
      J('eyJ', 'hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9'),
      J('eyJ', 'zdWIiOiJ1c2VyXzQyIn0'),
      'Stage2SignatureXYZ123',
    ].join('.');
    const synthDbPass = 'SuperSecretPgPass99';
    const synthDbUrl = J('postgres://', 'appuser', ':', synthDbPass, '@db.internal.example:5432/prod');
    const synthPemBody = 'MIIEowIBAAKCAQEAStage2PrivateKeyMaterial9876';
    const synthPem = J('-----BEGIN RSA PRIVATE', ' KEY-----\n', synthPemBody, '\n-----END RSA PRIVATE', ' KEY-----');
    const synthTruncPem = J('-----BEGIN PRIVATE', ' KEY-----\n', synthPemBody);
    const synthMcp = J('gtmcp', '_', 'Stage2McpToken0123456789');

    const cases = [
      { label: 'anthropic key', input: `upstream failed using ${synthAnthropic}`, forbidden: [synthAnthropic, 'Stage2UnifyTestKey'], tag: '[REDACTED:anthropic_key]' },
      { label: 'github pat', input: `clone denied with ${synthGithub}`, forbidden: [synthGithub, 'Stage2GitHubToken'], tag: '[REDACTED:github_token]' },
      { label: 'gitlab pat', input: `api failed with ${synthGitlab}`, forbidden: [synthGitlab, 'Stage2GitLabToken'], tag: '[REDACTED:gitlab_token]' },
      { label: 'stripe live key', input: `billing error for ${synthStripe}`, forbidden: [synthStripe, 'Stage2StripeSecret'], tag: '[REDACTED:stripe_key]' },
      { label: 'webhook secret', input: `sig check failed ${synthWebhook}`, forbidden: [synthWebhook, 'Stage2WebhookSecret'], tag: '[REDACTED:webhook_secret]' },
      { label: 'bearer jwt', input: `Authorization: Bearer ${synthJwt}`, forbidden: [synthJwt, 'Stage2SignatureXYZ123'], tag: '[REDACTED:auth_header]' },
      { label: 'standalone jwt', input: `bad token ${synthJwt} in request`, forbidden: [synthJwt, 'Stage2SignatureXYZ123'], tag: '[REDACTED:jwt]' },
      { label: 'postgres url', input: `connect failed: ${synthDbUrl}`, forbidden: [synthDbPass, `appuser:${synthDbPass}`], tag: '[REDACTED:url_credentials]' },
      { label: 'pem block', input: `load key failed:\n${synthPem}\nafter`, forbidden: [synthPemBody], tag: '[REDACTED:pem_private_key]' },
      { label: 'truncated pem', input: `load key failed:\n${synthTruncPem}`, forbidden: [synthPemBody], tag: '[REDACTED:pem_private_key]' },
      { label: 'gatetest mcp token', input: `invalid ${synthMcp}`, forbidden: [synthMcp, 'Stage2McpToken'], tag: '[REDACTED:gatetest_mcp_token]' },
    ];

    for (const c of cases) {
      const out = webApiError.redactForLog(c.input);
      assert.ok(out.includes(c.tag), `${c.label}: expected tag ${c.tag}, got ${out}`);
      for (const fragment of c.forbidden) {
        assert.equal(out.includes(fragment), false, `${c.label}: leaked fragment "${fragment}" in "${out}"`);
      }
      // Mirrored lib/api-error.js must produce identical output.
      assert.equal(libApiError.redactForLog(c.input), out, `${c.label}: lib/api-error.js diverged`);
    }

    // Error message, Error.stack, and Error object passed directly to redactForLog
    const err = new Error(`request failed: ${synthAnthropic} ${synthDbUrl} Bearer ${synthJwt} ${synthStripe} ${synthGithub}`);
    err.stack = `Error: ${err.message}\n    at fetchUpstream (/srv/app/client.js:42:11)\n    at handle (${synthGitlab})`;

    for (const sample of [err.message, err.stack, err]) {
      const out = webApiError.redactForLog(sample);
      for (const secret of [synthAnthropic, synthDbPass, synthJwt, synthStripe, synthGithub, synthGitlab]) {
        assert.equal(out.includes(secret), false, `Error sample leaked ${secret.slice(0, 12)}`);
      }
      assert.ok(out.includes('[REDACTED:'), 'Error sample must include canonical redaction markers');
    }

    // publicError and loggedFailure route through canonical redactForLog
    const pub = captureConsoleError(() => webApiError.publicError(err, 'scan_failed', 'unit-test'));
    assert.equal(pub.value.code, 'scan_failed');
    for (const secret of [synthAnthropic, synthDbPass, synthJwt, synthStripe, synthGithub]) {
      assert.equal(pub.lines.join(' ').includes(secret), false, `publicError leaked ${secret.slice(0, 12)}`);
    }

    const logFail = captureConsoleError(() => webApiError.loggedFailure('unit-test', err, 'authored fallback'));
    assert.equal(logFail.value, 'authored fallback');
    for (const secret of [synthAnthropic, synthDbPass, synthJwt, synthStripe, synthGithub]) {
      assert.equal(logFail.lines.join(' ').includes(secret), false, `loggedFailure leaked ${secret.slice(0, 12)}`);
    }
  });

  it('preserves log contracts: Cookie/Set-Cookie headers, query/JSON secret keys, spaced URL passwords, control-char stripping, and 500-char cap', () => {
    const cookieOut = webApiError.redactForLog('Cookie: session=sessVal999; theme=dark\nSet-Cookie: sid=sidVal888; HttpOnly');
    assert.equal(cookieOut.includes('sessVal999'), false);
    assert.equal(cookieOut.includes('sidVal888'), false);
    assert.ok(cookieOut.includes('[REDACTED:cookie_header]'));

    const kvOut = webApiError.redactForLog('GET /api?api_key=QuerySecret99&page=2 {"password": "JsonPass42"} token=BareTok77');
    for (const leaked of ['QuerySecret99', 'JsonPass42', 'BareTok77']) {
      assert.equal(kvOut.includes(leaked), false, `key-value secret leaked: ${leaked}`);
    }
    assert.ok(kvOut.includes('&page=2'), 'non-secret query param stays legible');

    const spacedUrlOut = webApiError.redactForLog(J('postgres://', 'svc', ':', 'my pass word', '@db.internal/app'));
    assert.equal(spacedUrlOut.includes('my pass word'), false);
    assert.ok(spacedUrlOut.includes('db.internal/app'));

    const ctrlOut = webApiError.redactForLog('fail \u0000\u001b[31mred\u001b[0m\u0007 ok');
    assert.equal(ctrlOut, 'fail red ok');

    const longInput = 'ECONNREFUSED ' + 'a'.repeat(700);
    assert.equal(webApiError.redactForLog(longInput).length, 500);
    assert.equal(webApiError.redactForLog(longInput, 80).length, 80);
    assert.equal(webApiError.redactForLog(null), '');
    assert.equal(webApiError.redactForLog(undefined), '');
  });

  it('redacts ANSI-wrapped and NUL-split secrets while preserving newline boundaries for Cookie headers', () => {
    const synthAnthropic = J('sk', '-ant-', 'api03-', 'AnsiSplitTestKey0123456789abcd');
    const ansiAnthropic = webApiError.redactForLog(`\x1b[31m${synthAnthropic}\x1b[0m`);
    assert.equal(ansiAnthropic, '[REDACTED:anthropic_key]');
    assert.equal(ansiAnthropic.includes('AnsiSplitTestKey'), false);

    const ansiBearer = webApiError.redactForLog('\x1b[31mBearer AnsiBearerTok998877\x1b[0m');
    assert.equal(ansiBearer, 'Bearer [REDACTED:auth_header]');
    assert.equal(ansiBearer.includes('AnsiBearerTok998877'), false);

    const nulSplit = webApiError.redactForLog(J('sk-ant-', '\x00', 'api03-NulSplitTestKey0123456789ab'));
    assert.equal(nulSplit, '[REDACTED:anthropic_key]');
    assert.equal(nulSplit.includes('NulSplitTestKey'), false);

    const multiLineCookie = webApiError.redactForLog('Cookie: secretCookieVal99\nnextLineSafe');
    assert.equal(multiLineCookie, 'Cookie: [REDACTED:cookie_header]\nnextLineSafe');
    assert.equal(multiLineCookie.includes('secretCookieVal99'), false);
    assert.ok(multiLineCookie.includes('\nnextLineSafe'), 'next line after Cookie header must remain intact');
  });

  it('handles 100 KB adversarial JWT prefix input in linear time with zero ReDoS stall', () => {
    const adversarial = 'eyJ-'.repeat(25000);
    assert.equal(adversarial.length, 100000);
    const t0 = performance.now();
    const textOut = canonical.redactText(adversarial);
    const logOut = webApiError.redactForLog(adversarial);
    const elapsedMs = performance.now() - t0;
    assert.equal(textOut.length, 100000);
    assert.equal(logOut.length, 500);
    assert.ok(elapsedMs < 500, `expected linear-time JWT scan (< 500 ms), took ${elapsedMs.toFixed(1)} ms`);
  });

  it('redacts compound secret suffixes completely and avoids stray trailing brackets on pre-redacted Authorization headers', () => {
    const compoundKv = webApiError.redactForLog(J('api_key=', 'whsec', '_', '12345678', '-restOfSecret'));
    assert.equal(compoundKv, 'api_key=[REDACTED:credential]');
    assert.equal(compoundKv.includes('restOfSecret'), false);

    const compoundBearer = webApiError.redactForLog(J('Bearer ', 'ghp', '_', '12345678901234567890', ':secretSuffix'));
    assert.equal(compoundBearer, 'Bearer [REDACTED:auth_header]');
    assert.equal(compoundBearer.includes('secretSuffix'), false);

    const compoundBasic = webApiError.redactForLog(J('Basic ', 'ghp', '_', '12345678901234567890', '-basicSuffix'));
    assert.equal(compoundBasic, 'Basic [REDACTED:auth_header]');
    assert.equal(compoundBasic.includes('basicSuffix'), false);

    const authMcpInput = J('Authorization: Bearer ', 'gtmcp', '_', 'Stage2McpToken0123456789');
    const authMcpLog = webApiError.redactForLog(authMcpInput);
    const authMcpText = canonical.redactText(authMcpInput);
    assert.equal(authMcpLog, 'Authorization: Bearer [REDACTED:gatetest_mcp_token]');
    assert.equal(authMcpText, 'Authorization: Bearer [REDACTED:gatetest_mcp_token]');
    assert.equal(authMcpLog.includes(']]'), false, `stray trailing bracket in ${authMcpLog}`);

    const authMcpCompound = webApiError.redactForLog(`${authMcpInput}-compoundTail`);
    assert.equal(authMcpCompound, 'Authorization: Bearer [REDACTED:auth_header]');
    assert.equal(authMcpCompound.includes('compoundTail'), false);
    assert.equal(authMcpCompound.includes(']]'), false);
  });
});

describe('GT-S.17 Stage 2 Control Pair 2: quiet controls — ordinary error text and code stay legible and unmangled', () => {
  it('leaves normal network errors, file paths, and HTTP status codes intact', () => {
    const quietCases = [
      'connect ECONNREFUSED 127.0.0.1:5432',
      'ENOENT: no such file or directory, open src/core/runner.js',
      'upstream returned HTTP 502 Bad Gateway for /api/scan/status',
      'TypeError: Cannot read properties of undefined (reading "findings") at src/core/runner.js:118:14',
      'TLS handshake failed for https://example.com/health (HTTP 503)',
    ];
    for (const msg of quietCases) {
      assert.equal(webApiError.redactForLog(msg), msg, `quiet error mangled: ${msg}`);
    }

    // Source-code redaction via canonical redactText must still leave normal code untouched.
    const normalCode = 'function mapItem(item) { return { key: item.id, token: item.label }; }';
    assert.equal(canonical.redactText(normalCode), normalCode);
    assert.equal(canonical.containsSecretShape(normalCode), false);
  });
});

describe('GT-S.17 Stage 2 Control Pair 3: structural anti-duplication guard (Doctrine 4 / KI 224)', () => {
  it('delegates website/app/lib/api-error.js and lib/api-error.js directly to src/core/redact.js with zero local secret regex tables', () => {
    assert.strictEqual(webApiError.redactForLog, canonical.redactForLog, 'website/app/lib/api-error.js must re-export canonical redactForLog');
    assert.strictEqual(libApiError.redactForLog, canonical.redactForLog, 'lib/api-error.js must re-export canonical redactForLog');

    const webSrc = fs.readFileSync(path.join(ROOT, 'website', 'app', 'lib', 'api-error.js'), 'utf8');
    const libSrc = fs.readFileSync(path.join(ROOT, 'lib', 'api-error.js'), 'utf8');

    assert.match(webSrc, /require\s*\(\s*['"]\.\.\/\.\.\/\.\.\/src\/core\/redact(?:\.js)?['"]\s*\)/, 'website/app/lib/api-error.js must import src/core/redact.js');
    assert.match(libSrc, /require\s*\(\s*['"]\.\.\/src\/core\/redact(?:\.js)?['"]\s*\)/, 'lib/api-error.js must import ../src/core/redact.js');

    const forbiddenLocalPatterns = [
      /function\s+redactForLog\s*\(/,
      /BEGIN \[A-Z \]\*PRIVATE KEY/,
      /\\bsk-ant-/,
      /\\bgh\[pousr\]_/,
      /\\bglpat-/,
      /\\bAKIA/,
      /\\bwhsec_/,
      /\\bgtmcp_/,
      /\\beyJ/,
    ];
    for (const [label, src] of [['website/app/lib/api-error.js', webSrc], ['lib/api-error.js', libSrc]]) {
      for (const re of forbiddenLocalPatterns) {
        assert.doesNotMatch(src, re, `${label} must not re-declare duplicate secret redaction pattern ${re}`);
      }
    }

    assert.deepEqual(drift(plan()), [], 'lib/ must stay byte-for-byte synced with website/app/lib via scripts/sync-lib.js');
  });
});
