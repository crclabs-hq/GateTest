'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const canonical = require('../src/core/redact');
const auditRedactor = require('../src/core/audit-evidence-redactor');
const { assertGrowsLinearly } = require('./helpers/growth-guard');

const {
  pseudonym,
  redactText,
  redactJsonValue,
  detectResidualText,
  detectResidualJson,
  redactDirectory,
  signRedactionCertificate,
  verifyRedactionCertificate,
} = auditRedactor;

const ROOT = path.resolve(__dirname, '..');
const J = (...parts) => parts.join('');
const SALT = 'gt-s17-audit-unify-salt';
const tmpDirs = [];
const makeTempDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-audit-'));
  tmpDirs.push(d);
  return d;
};
afterEach(() => { for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('GT-S.17 Control Pair 1: Doctrine 4 structural ratchet & zero circular require', () => {
  it('derives PEM, URL userinfo, and Bearer/Basic shapes from src/core/redact.js with zero duplicate literals', () => {
    const auditSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'audit-evidence-redactor.js'), 'utf8');
    const canonicalSrc = fs.readFileSync(path.join(ROOT, 'src', 'core', 'redact.js'), 'utf8');

    assert.match(auditSrc, /require\s*\(\s*['"]\.\/redact(?:\.js)?['"]\s*\)/, 'must import ./redact');
    assert.match(auditSrc, /\bREDACT_RULES\b/, 'must consume REDACT_RULES');
    assert.match(auditSrc, /\bisAuthTokenShape\b/, 'must consume canonical isAuthTokenShape');
    assert.equal(typeof canonical.isAuthTokenShape, 'function', 'canonical redact.js must export isAuthTokenShape');
    assert.doesNotMatch(canonicalSrc, /audit-evidence-redactor/, 'src/core/redact.js must not require audit-evidence-redactor');
    assert.doesNotMatch(canonicalSrc, /\brequire\s*\(/, 'src/core/redact.js must remain zero-dependency (no circular cycles)');

    const forbiddenInlineLiterals = [
      /const\s+PEM_BLOCK_RE\s*=\s*\//,
      /const\s+URL_USERINFO_RE\s*=\s*\//,
      /const\s+BEARER_TOKEN_RE\s*=\s*\//,
      /const\s+hasBearerShape\s*=/,
      /-----BEGIN/,
      /PRIVATE\\s\+KEY/,
      /Bearer\[ \\t\]\+/,
    ];
    for (const re of forbiddenInlineLiterals) {
      assert.doesNotMatch(auditSrc, re, `duplicate inline credential regex literal found: ${re}`);
    }
  });

  it('clones canonical RegExp instances so lastIndex state is never shared with src/core/redact.js', () => {
    const pem = J('-----BEGIN RSA-PSS PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEAtest\n-----END RSA-PSS PRIVATE', ' KEY-----');
    const url = J('https://', 'svc', ':', 'SecretPass99', '@db.internal.example/app');
    const auth = J('Authorization: Bearer ', 'tok_short_1234');
    const sample = `${pem}\n${url}\n${auth}`;

    for (const rule of canonical.REDACT_RULES) rule.re.lastIndex = 9999;
    const res = redactText(sample, { salt: SALT });
    assert.equal(res.counts.PEM_BLOCK, 1);
    assert.equal(res.counts.URL_CREDENTIAL, 1);
    assert.equal(res.counts.BEARER_TOKEN, 1);
    assert.deepEqual(detectResidualText(res.text), []);
    for (const rule of canonical.REDACT_RULES) rule.re.lastIndex = 0;
  });
});

describe('GT-S.17 Control Pair 2: positive & negative controls for PEM, URL userinfo, Bearer, residual check & DSSE', () => {
  it('redacts PEM (incl. RSA-PSS), URL userinfo, and Bearer/Basic tokens with HMAC pseudonyms and idempotency', () => {
    const rsaPssPem = J('-----BEGIN RSA-PSS PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEA9x8k2m4p7q\n-----END RSA-PSS PRIVATE', ' KEY-----');
    const urlCreds = J('svcuser', ':', 'PgSecret:Pass99');
    const dbUrl = J('postgres://', urlCreds, '@db.internal.example:5432/prod');
    const shortHeaderTok = 'tok_short_99';
    const longBareTok = 'tok_' + 'k'.repeat(24);
    const basicTok = 'dXNlcjpwYXNz';

    const input = [
      rsaPssPem,
      `dsn=${dbUrl}`,
      `Authorization: Bearer ${shortHeaderTok}`,
      `Authorization: Bearer ${longBareTok}`,
      `Authorization: Basic ${basicTok}`,
      `bare=Bearer ${longBareTok}`,
    ].join('\n');

    assert.deepEqual(detectResidualText(rsaPssPem), ['PEM_BLOCK']);
    assert.ok(detectResidualText(`dsn=${dbUrl}`).includes('URL_CREDENTIAL'));
    assert.deepEqual(detectResidualText(`Authorization: Bearer ${shortHeaderTok}`), ['BEARER_TOKEN']);
    assert.deepEqual(detectResidualText(`bare=Bearer ${longBareTok}`), ['BEARER_TOKEN']);
    for (const cat of ['PEM_BLOCK', 'URL_CREDENTIAL', 'BEARER_TOKEN']) {
      assert.ok(detectResidualText(input).includes(cat), `expected residual ${cat}`);
    }

    const first = redactText(input, { salt: SALT });
    assert.equal(first.counts.PEM_BLOCK, 1);
    assert.equal(first.counts.URL_CREDENTIAL, 1);
    assert.equal(first.counts.BEARER_TOKEN, 4);
    assert.equal(first.redactionCount, 6);

    assert.ok(first.text.includes(pseudonym('PEM_BLOCK', rsaPssPem, SALT)));
    assert.ok(first.text.includes(`postgres://${pseudonym('URL_CREDENTIAL', urlCreds, SALT)}@db.internal.example:5432/prod`));
    assert.ok(first.text.includes(`Authorization: Bearer ${pseudonym('BEARER_TOKEN', shortHeaderTok, SALT)}`));
    assert.ok(first.text.includes(`Authorization: Basic ${pseudonym('BEARER_TOKEN', basicTok, SALT)}`));
    assert.ok(first.text.includes(`bare=Bearer ${pseudonym('BEARER_TOKEN', longBareTok, SALT)}`));

    for (const raw of ['MIIEowIBAAKCAQEA9x8k2m4p7q', 'PgSecret:Pass99', shortHeaderTok, longBareTok, basicTok]) {
      assert.equal(first.text.includes(raw), false, `raw secret leaked: ${raw}`);
    }

    assert.deepEqual(detectResidualText(first.text), []);
    assert.equal(canonical.containsSecretShape(first.text), false);

    const second = redactText(first.text, { salt: SALT });
    assert.equal(second.text, first.text);
    assert.equal(second.redactionCount, 0);
  });

  it('quiet controls: leaves public PEM, non-credential URLs, and ordinary Bearer prose untouched', async () => {
    const publicPem = J('-----BEGIN PUBLIC', ' KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC', ' KEY-----');
    const quietInputs = [
      publicPem,
      'Bearer of good news arrived at noon.',
      'Version 2.1.0 supports Bearer authentication against 203.0.113.10.',
      'https://registry.npmjs.org/@scope/pkg-name',
      'https://docs.example.com:8443/api/reference?page=2&sort=asc',
    ];
    for (const line of quietInputs) {
      const res = redactText(line, { salt: SALT });
      assert.equal(res.redactionCount, 0, `unexpected redaction on quiet input: ${line} -> ${res.text}`);
      assert.equal(res.text, line);
      assert.deepEqual(detectResidualText(line), []);
    }

    // ReDoS regression guard inherited from canonical pem_private_key rule
    const unclosedHeaderLine = `${J('-----BEGIN PRIVATE', ' KEY-----')}\n`;
    const res = redactText(unclosedHeaderLine.repeat(1800), { salt: SALT });
    assert.equal(res.redactionCount, 0);
    await assertGrowsLinearly(assert, 'audit-redactor unclosed PEM headers', (n) => {
      const input = unclosedHeaderLine.repeat(n);
      return () => redactText(input, { salt: SALT });
    }, { sizes: [225, 1800], maxEscalation: 1 });
  });

  it('preserves redactDirectory bundle & Ed25519 DSSE certificate parity with clean idempotent re-run', () => {
    const dir = makeTempDir();
    const inDir = path.join(dir, 'bundle-in');
    const outDir = path.join(dir, 'bundle-out');
    const outDir2 = path.join(dir, 'bundle-out-2');
    fs.mkdirSync(inDir, { recursive: true });

    const rsaPssPem = J('-----BEGIN RSA-PSS PRIVATE', ' KEY-----\nMIIEowIBAAKCAQEAcertTest\n-----END RSA-PSS PRIVATE', ' KEY-----');
    const bearerTok = 'tok_' + 'z'.repeat(24);
    fs.writeFileSync(path.join(inDir, 'trace.log'), [
      rsaPssPem,
      `Authorization: Bearer ${bearerTok}`,
      'dsn=https://svc:Pass9876@repo.internal.example/git',
      'owner=audit@corp.example',
    ].join('\n'), 'utf8');

    const report = redactDirectory(inDir, outDir, { salt: SALT });
    assert.equal(report.verdict, 'PASSED');
    assert.equal(report.exitCode, 0);
    assert.deepEqual(report.counts, { EMAIL: 1, BEARER_TOKEN: 1, URL_CREDENTIAL: 1, PRIVATE_IP: 0, HOST_PATH: 0, PEM_BLOCK: 1, JSON_SECRET: 0 });
    assert.deepEqual(report.leaks, []);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const cert = signRedactionCertificate(report, privateKey);
    const verified = verifyRedactionCertificate(cert, publicKey);
    assert.equal(verified.verified, true);
    assert.equal(verified.verdict, 'PASSED');
    assert.equal(verified.outputDigestSha256, report.outputDigestSha256);

    const secondRun = redactDirectory(outDir, outDir2, { salt: SALT });
    assert.equal(secondRun.verdict, 'PASSED');
    assert.equal(secondRun.redactionCount, 0);
    assert.equal(secondRun.inputDigestSha256, secondRun.outputDigestSha256);
  });
});

describe('GT-S.17 Control Pair 3: real third-party fixture (express-package.json)', () => {
  it('pseudonymizes contributor emails only, preserves deps/scripts/URLs, leaves zero residuals, and is idempotent', () => {
    const raw = fs.readFileSync(path.join(ROOT, 'tests', 'fixtures', 'real', 'redactor', 'express-package.json'), 'utf8');
    const first = redactText(raw, { salt: SALT });

    assert.deepEqual(first.counts, { EMAIL: 8, BEARER_TOKEN: 0, URL_CREDENTIAL: 0, PRIVATE_IP: 0, HOST_PATH: 0, PEM_BLOCK: 0, JSON_SECRET: 0 });
    assert.equal(first.redactionCount, 8);
    assert.deepEqual(detectResidualText(first.text), []);

    const parsedIn = JSON.parse(raw);
    const parsedOut = JSON.parse(first.text);
    assert.deepEqual(parsedOut.dependencies, parsedIn.dependencies);
    assert.deepEqual(parsedOut.devDependencies, parsedIn.devDependencies);
    assert.deepEqual(parsedOut.scripts, parsedIn.scripts);
    assert.equal(parsedOut.homepage, 'https://expressjs.com/');
    assert.equal(parsedOut.funding.url, 'https://opencollective.com/express');
    assert.equal(first.text.includes('tj@vision-media.ca'), false);
    assert.ok(parsedOut.author.includes(pseudonym('EMAIL', 'tj@vision-media.ca', SALT)));

    const second = redactText(first.text, { salt: SALT });
    assert.equal(second.text, first.text);
    assert.equal(second.redactionCount, 0);
  });
});

describe('GT-S.17 Control Pair 4: Round-2 differential regression probes (short/case/padded/JSON/backtick/quiet)', () => {
  it('redacts 8/12/16/19-char bare Bearer tokens, case variants, ==-padded base64 tokens, JSON headers, and crafted bypasses', () => {
    const firingCases = [
      { label: '8-char bare Bearer', input: 'Bearer abc12345', raw: 'abc12345' },
      { label: '12-char bare Bearer', input: 'Bearer tok_12345678', raw: 'tok_12345678' },
      { label: '16-char bare Bearer', input: 'Bearer tok_123456789012', raw: 'tok_123456789012' },
      { label: '19-char bare Bearer', input: 'Bearer tok_123456789012345', raw: 'tok_123456789012345' },
      { label: 'lowercase bearer 24', input: 'bearer tok_12345678901234567890', raw: 'tok_12345678901234567890' },
      { label: 'uppercase BEARER 24', input: 'BEARER tok_12345678901234567890', raw: 'tok_12345678901234567890' },
      { label: 'padded b64 Bearer 20', input: 'Bearer abcdefghijklmnopqr==', raw: 'abcdefghijklmnopqr==', noTrailingEq: true },
      { label: 'padded b64 Bearer 26', input: 'Bearer YWJjZGVmZ2hpamtsbW5vcHFy==', raw: 'YWJjZGVmZ2hpamtsbW5vcHFy==', noTrailingEq: true },
      { label: 'padded b64 Basic 24', input: 'Basic dXNlcjpwYXNzd29yZDEyMw==', raw: 'dXNlcjpwYXNzd29yZDEyMw==', noTrailingEq: true },
      { label: 'JSON text Authorization', input: '{"Authorization":"Bearer tok_123456789012"}', raw: 'tok_123456789012' },
      { label: 'MCP-SETUP JSON header', input: '"headers": { "Authorization": "Bearer gtmcp_..." }', raw: 'gtmcp_...' },
      { label: 'crafted auth_header bypass', input: 'Authorization: Bearer [REDACTED:auth_header]extra_secret', raw: 'extra_secret' },
      { label: 'crafted pseudonym bypass', input: 'Authorization: Bearer [REDACTED:BEARER_TOKEN:0123456789]extra_secret', raw: 'extra_secret' },
    ];

    for (const c of firingCases) {
      assert.deepEqual(detectResidualText(c.input), ['BEARER_TOKEN'], `${c.label}: expected residual before redaction`);
      const auditOut = redactText(c.input, { salt: SALT });
      assert.equal(auditOut.counts.BEARER_TOKEN, 1, `${c.label}: expected 1 BEARER_TOKEN count`);
      assert.equal(auditOut.text.includes(c.raw), false, `${c.label}: leaked raw token in audit output: ${auditOut.text}`);
      if (c.noTrailingEq) assert.equal(auditOut.text.includes('=='), false, `${c.label}: leaked trailing == in audit output: ${auditOut.text}`);
      assert.deepEqual(detectResidualText(auditOut.text), [], `${c.label}: residual remained after audit redaction`);
      const auditSecond = redactText(auditOut.text, { salt: SALT });
      assert.equal(auditSecond.text, auditOut.text, `${c.label}: audit redactor not idempotent`);
      assert.equal(auditSecond.redactionCount, 0);

      assert.equal(canonical.containsSecretShape(c.input), true, `${c.label}: canonical containsSecretShape false`);
      const canonOut = canonical.redactText(c.input);
      assert.equal(canonOut.includes(c.raw), false, `${c.label}: leaked raw token in canonical output: ${canonOut}`);
      if (c.noTrailingEq) assert.equal(canonOut.includes('=='), false, `${c.label}: leaked trailing == in canonical output: ${canonOut}`);
      assert.equal(canonical.containsSecretShape(canonOut), false, `${c.label}: canonical residual after redaction`);
      assert.equal(canonical.redactText(canonOut), canonOut, `${c.label}: canonical redactor not idempotent`);
    }

    // JS object Authorization header via redactJsonValue & detectResidualJson
    const jsonInput = { headers: { Authorization: 'Bearer tok_123456789012' } };
    assert.deepEqual(detectResidualJson(jsonInput), ['BEARER_TOKEN']);
    const jsonOut = redactJsonValue(jsonInput, { salt: SALT });
    assert.equal(jsonOut.counts.BEARER_TOKEN, 1);
    assert.equal(jsonOut.value.headers.Authorization, `Bearer ${pseudonym('BEARER_TOKEN', 'tok_123456789012', SALT)}`);
    assert.deepEqual(detectResidualJson(jsonOut.value), []);
  });

  it('preserves Markdown closing backticks and keeps Basic/Bearer quiet controls and newline-split tokens untouched', () => {
    const backtickCases = [
      { input: 'Auth: `Authorization: Bearer gtmcp_1234567890abcdef` -> ok', raw: 'gtmcp_1234567890abcdef' },
      { input: 'Headers: `Authorization: Bearer gt_your_api_key`', raw: 'gt_your_api_key' },
    ];
    for (const c of backtickCases) {
      const auditOut = redactText(c.input, { salt: SALT });
      assert.equal(auditOut.counts.BEARER_TOKEN, 1);
      assert.equal(auditOut.text.includes(c.raw), false);
      assert.equal(auditOut.text.includes(`${pseudonym('BEARER_TOKEN', c.raw, SALT)}\``), true, `closing backtick swallowed: ${auditOut.text}`);
      assert.deepEqual(detectResidualText(auditOut.text), []);
      assert.equal(redactText(auditOut.text, { salt: SALT }).redactionCount, 0);

      const canonOut = canonical.redactText(c.input);
      assert.equal(canonOut.includes(c.raw), false);
      assert.match(canonOut, /`Authorization: Bearer \[REDACTED:[a-z_]+\]`/, `canonical swallowed closing backtick: ${canonOut}`);
      assert.equal(canonical.containsSecretShape(canonOut), false);
      assert.equal(canonical.redactText(canonOut), canonOut);
    }

    const quietCases = [
      'Basic authentication_middleware',
      'Bearer AuthenticationServer',
      'Bearer of good news',
      'Bearer\ntok_12345678901234567890',
      'Authorization: Bearer\ntok_12345678901234567890',
    ];
    for (const line of quietCases) {
      const auditRes = redactText(line, { salt: SALT });
      assert.equal(auditRes.redactionCount, 0, `audit false positive on quiet control: ${line} -> ${auditRes.text}`);
      assert.equal(auditRes.text, line);
      assert.deepEqual(detectResidualText(line), [], `audit residual false positive on quiet control: ${line}`);

      assert.equal(canonical.containsSecretShape(line), false, `canonical containsSecretShape false positive on: ${line}`);
      assert.equal(canonical.redactText(line), line, `canonical false positive on quiet control: ${line}`);
    }
  });
});

describe('GT-S.17 Control Pair 5: Round-3 prose/env-var/key-assignment quiet controls & dotted/padded positive controls', () => {
  it('leaves English prose, trailing periods, hyphenated words, key assignments, and SCREAMING_SNAKE_CASE env vars untouched', () => {
    const quietProseAndIds = [
      'Use Bearer authentication.',
      'treat the issued key as you would any bearer credential.',
      'HMAC when the header is present; bearer otherwise. A body',
      'Identity and payment are bearer strings.**',
      'public-status-collect.ts passes the bearer server-side',
      'Bearer password="x"',
      'Bearer api_key="x"',
      'Bearer CRON_SECRET',
      'Bearer RESEND_API_KEY',
      'Bearer TALLRIG_API_KEY',
      'Bearer SOME_LONG_ENVIRONMENT_VARIABLE_NAME',
    ];
    for (const line of quietProseAndIds) {
      assert.equal(canonical.containsSecretShape(line), false, `canonical containsSecretShape FP: ${line}`);
      assert.equal(canonical.redactText(line), line, `canonical redactText FP: ${line}`);
      const auditRes = redactText(line, { salt: SALT });
      assert.equal(auditRes.redactionCount, 0, `audit redactText FP: ${line} -> ${auditRes.text}`);
      assert.equal(auditRes.text, line);
      assert.deepEqual(detectResidualText(line), [], `audit detectResidualText FP: ${line}`);
    }
  });

  it('redacts trailing-period tokens, dotted JWTs, single-= and ==-padded base64 tokens cleanly in linear time', async () => {
    const jwtTok = J('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxMjMifQ', '.', 'abc123def456');
    const positiveCases = [
      { label: 'tok + trailing period', input: 'Bearer tok_12345678.', expectedCanon: 'Bearer [REDACTED:auth_header].', raw: 'tok_12345678', endsDot: true },
      { label: 'JWT + trailing period', input: `Bearer ${jwtTok}.`, expectedCanon: 'Bearer [REDACTED:auth_header].', raw: jwtTok, endsDot: true },
      { label: 'dotted token', input: 'Bearer tok_12345678.extra', expectedCanon: 'Bearer [REDACTED:auth_header]', raw: 'tok_12345678.extra', endsDot: false },
      { label: 'single-= base64 Bearer', input: 'Bearer dXNlcjpwYXN=', expectedCanon: 'Bearer [REDACTED:auth_header]', raw: 'dXNlcjpwYXN=', endsDot: false },
      { label: 'double-== base64 Bearer', input: 'Bearer abcdefghijklmnopqr==', expectedCanon: 'Bearer [REDACTED:auth_header]', raw: 'abcdefghijklmnopqr==', endsDot: false },
    ];
    for (const c of positiveCases) {
      assert.equal(canonical.containsSecretShape(c.input), true, `${c.label}: canonical missed`);
      const canonOut = canonical.redactText(c.input);
      assert.equal(canonOut, c.expectedCanon, `${c.label}: canonical mismatch`);
      assert.equal(canonical.containsSecretShape(canonOut), false, `${c.label}: canonical residual`);
      assert.equal(canonical.redactText(canonOut), canonOut, `${c.label}: canonical not idempotent`);

      assert.deepEqual(detectResidualText(c.input), ['BEARER_TOKEN'], `${c.label}: audit missed residual`);
      const auditOut = redactText(c.input, { salt: SALT });
      assert.equal(auditOut.counts.BEARER_TOKEN, 1, `${c.label}: audit count`);
      assert.equal(auditOut.text.includes(c.raw), false, `${c.label}: audit leaked raw`);
      if (c.endsDot) assert.equal(auditOut.text.endsWith('.'), true, `${c.label}: audit swallowed trailing period: ${auditOut.text}`);
      assert.deepEqual(detectResidualText(auditOut.text), [], `${c.label}: audit residual remained`);
      assert.equal(redactText(auditOut.text, { salt: SALT }).redactionCount, 0, `${c.label}: audit not idempotent`);
    }

    await assertGrowsLinearly(assert, 'dotted Bearer ReDoS guard', (n) => {
      const redosProbe = `Bearer ${'a.'.repeat(n)}`;
      return () => {
        canonical.redactText(redosProbe);
        redactText(redosProbe, { salt: SALT });
      };
    }, { sizes: [6250, 50000], maxEscalation: 1 });
  });
});
