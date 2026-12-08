'use strict';

// GT-S.17 / ADR-030 Stage 6 — Canonical Redactor Unification Control-Pair Tests.
// Covers Transcript Export (scripts/lib/chatlog.js), Fix-Path Display
// (website/app/lib/fix-path-screening.js), and Fresh DB Probe Error Redaction
// (website/app/lib/db-fresh-connect.js). Secret fixtures are joined dynamically
// so this file contains zero literal secret shapes.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const chatlog = require('../scripts/lib/chatlog');
const fixPathScreening = require('../website/app/lib/fix-path-screening');
const dbFreshConnect = require('../website/app/lib/db-fresh-connect');

const ROOT = path.resolve(__dirname, '..');
const EXPRESS_PKG = fs.readFileSync(
  path.join(ROOT, 'tests', 'fixtures', 'real', 'redactor', 'express-package.json'),
  'utf8',
);

const j = (...parts) => parts.join('');
const FIXTURES = Object.freeze({
  anthropic: j('sk', '-ant-api03-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'),
  gitlab: j('glpat', '-', 'AbCdEf1234567890GhIjKlMn'),
  huggingface: j('hf', '_', 'AbCdEf1234567890GhIjKlMnOpQr'),
  stripeRestricted: j('rk', '_live_', '1234567890AbCdEf12345678'),
  gtmcp: j('gtmcp', '_', '9f8e7d6c5b4a3210'),
  awsTemp: j('AS', 'IA', '1234567890ABCDEF'),
  bearerToken: j('Ab9Cd8Ef7Gh6Ij5Kl4Mn3Op2Qr1'),
  jwt: j('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiJ1c2VyMSJ9', '.', 'sigAbc123XYZ'),
  redisUrl: j('redis://', 'default', ':', 'Sup3rS3cretPw', '@cache.internal:6379/0'),
  pem: j('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeybody\n-----END RSA ', 'PRIVATE KEY-----'),
  sendgrid: j('SG.', 'Ab12Cd34Ef56Gh78Ij90', '.', 'Kl12Mn34Op56Qr78St90Uv12Wx34'),
});

const DB_URL = j('postgres://', 'gtuser', ':', 's3cretpw', '@db.internal.example:5432/gatetest');

describe('GT-S.17 Stage 6 — Static canonical redactor wiring', () => {
  it('all 3 Stage 6 surfaces require canonical src/core/redact', () => {
    const surfaces = [
      ['scripts/lib/chatlog.js', /require\(['"]\.\.\/\.\.\/src\/core\/redact(?:\.js)?['"]\)/],
      ['website/app/lib/fix-path-screening.js', /require\(['"]\.\.\/\.\.\/\.\.\/src\/core\/redact(?:\.js)?['"]\)/],
      ['website/app/lib/db-fresh-connect.js', /require\(['"]\.\.\/\.\.\/\.\.\/src\/core\/redact(?:\.js)?['"]\)/],
    ];
    for (const [rel, pattern] of surfaces) {
      const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.match(src, pattern, `${rel} must import canonical src/core/redact`);
      assert.match(src, /\bredactText\b/, `${rel} must invoke canonical redactText`);
    }
  });
});

describe('GT-S.17 Stage 6 — Surface 1: scripts/lib/chatlog.js', () => {
  it('redacts every canonical secret shape in redactSecrets and rendered transcript markdown', () => {
    const sample = [
      `anthropic=${FIXTURES.anthropic}`,
      `gitlab ${FIXTURES.gitlab}`,
      `hf ${FIXTURES.huggingface}`,
      `stripe ${FIXTURES.stripeRestricted}`,
      `mcp ${FIXTURES.gtmcp}`,
      `aws ${FIXTURES.awsTemp}`,
      `Bearer ${FIXTURES.bearerToken}`,
      `jwt ${FIXTURES.jwt}`,
      `cache ${FIXTURES.redisUrl}`,
      FIXTURES.pem,
    ].join('\n');

    const redacted = chatlog.redactSecrets(sample);
    const md = chatlog.renderChatlog(
      { platform: 'GateTest', account: 'dev@example.com', userName: 'Craig', sessionIds: ['s-stage6'] },
      [
        { kind: 'user', at: '2026-12-08T04:00:00Z', text: sample },
        { kind: 'claude', at: '2026-12-08T04:01:00Z', text: `Rotated ${FIXTURES.gitlab} and ${FIXTURES.huggingface}.` },
      ],
    );

    const forbidden = [
      FIXTURES.anthropic,
      FIXTURES.gitlab,
      FIXTURES.huggingface,
      FIXTURES.stripeRestricted,
      FIXTURES.gtmcp,
      FIXTURES.awsTemp,
      FIXTURES.bearerToken,
      FIXTURES.jwt,
      'Sup3rS3cretPw',
      'MIIEowIBAAKCAQEAtestkeybody',
    ];
    for (const secret of forbidden) {
      assert.equal(redacted.includes(secret), false, `redactSecrets leaked: ${secret}`);
      assert.equal(md.includes(secret), false, `renderChatlog leaked: ${secret}`);
    }
    assert.match(redacted, /\[REDACTED:gitlab_token\]/);
    assert.match(redacted, /\[REDACTED:huggingface_token\]/);
    assert.match(redacted, /\[REDACTED:aws_access_key\]/);
    assert.match(redacted, /\[REDACTED:auth_header\]/);
    assert.match(redacted, /redis:\/\/\[redacted:url-credentials\]@cache\.internal:6379\/0/);
    assert.equal(chatlog.redactSecrets(redacted), redacted, 'must be idempotent across canonical + chatlog markers');
  });

  it('closes spoofed marker suffix attacks without corrupting legitimate chatlog markers', () => {
    const spoofedAuth = `Authorization: Bearer [redacted:auth-header]RealSecretTail99`;
    const authOut = chatlog.redactSecrets(spoofedAuth);
    assert.equal(authOut.includes('RealSecretTail99'), false, `spoofed auth leaked: ${authOut}`);
    assert.equal(authOut, 'Authorization: Bearer [redacted:auth-header]');

    const spoofedUrl = 'postgres://[redacted:url-credentials]:RealPass99@db.internal:5432/app';
    const urlOut = chatlog.redactSecrets(spoofedUrl);
    assert.equal(urlOut.includes('RealPass99'), false, `spoofed url leaked: ${urlOut}`);
    assert.equal(urlOut, 'postgres://[redacted:url-credentials]@db.internal:5432/app');
  });

  it('allocates globally unique placeholder tokens even when forged chatlog tokens collide with :0', () => {
    const forgedMarker = `[REDACTED:chatlog_marker:0] ${j('postgres://', 'u', ':', 'pw1', '@db.internal/app')} Authorization: Bearer ${FIXTURES.bearerToken}`;
    const markerOut = chatlog.redactSecrets(forgedMarker);
    assert.equal(
      markerOut,
      '[REDACTED:chatlog_marker:0] postgres://[redacted:url-credentials]@db.internal/app Authorization: Bearer [redacted:auth-header]',
    );

    const forgedProse = '[REDACTED:chatlog_prose:0] Authorization: Bearer tokens and Authorization: Bearer header';
    assert.equal(chatlog.redactSecrets(forgedProse), forgedProse);
  });

  it('control: preserves real express-package.json (zero canonical false positives) and normal transcript dialogue', () => {
    const out = chatlog.redactSecrets(EXPRESS_PKG);
    assert.equal(out.includes('[REDACTED:'), false, 'canonical pass must emit zero false positives on express-package.json');
    // Only pre-existing CREDENTIAL_COLON rule touches JSON key "pbkdf2-password"; all other 98 lines stay byte-identical.
    const origLines = EXPRESS_PKG.split('\n');
    const outLines = out.split('\n');
    const changed = origLines.map((l, i) => (l !== outLines[i] ? i + 1 : null)).filter(Boolean);
    assert.deepEqual(changed, [78]);
    const cleanPkg = origLines.filter((l) => !l.includes('pbkdf2-password')).join('\n');
    assert.equal(chatlog.redactSecrets(cleanPkg), cleanPkg);

    const dialogue = [
      'Checked src/core/redact.js and website/app/lib/fix-path-screening.js at 2026-12-08T04:59:44Z.',
      'Authorization: Bearer tokens are documented in docs/SECURITY.md.',
      '{"status":"PASSED","blockingCount":0,"unparsedFiles":0}',
    ].join('\n');
    assert.equal(chatlog.redactSecrets(dialogue), dialogue);
  });
});

describe('GT-S.17 Stage 6 — Surface 2: website/app/lib/fix-path-screening.js', () => {
  it('redacts canonical and vendor-shaped secrets without corrupting auth markers', () => {
    const input = [
      `Use ${FIXTURES.anthropic} or ${FIXTURES.gitlab} or ${FIXTURES.huggingface}`,
      `MCP=${FIXTURES.gtmcp} SG=${FIXTURES.sendgrid}`,
      `Authorization: Bearer ${FIXTURES.anthropic}`,
      `Bearer ${FIXTURES.bearerToken}`,
      `URL ${FIXTURES.redisUrl}`,
      FIXTURES.pem,
    ].join('\n');

    const out = fixPathScreening.redactForDisplay(input);
    for (const secret of [
      FIXTURES.anthropic,
      FIXTURES.gitlab,
      FIXTURES.huggingface,
      FIXTURES.gtmcp,
      FIXTURES.sendgrid,
      FIXTURES.bearerToken,
      'Sup3rS3cretPw',
      'MIIEowIBAAKCAQEAtestkeybody',
    ]) {
      assert.equal(out.includes(secret), false, `redactForDisplay leaked: ${secret}`);
    }
    assert.match(out, /\[REDACTED:anthropic_key\]/);
    assert.match(out, /\[REDACTED:gitlab_token\]/);
    assert.match(out, /\[REDACTED:huggingface_token\]/);
    assert.match(out, /\[REDACTED:gatetest_mcp_token\]/);
    assert.match(out, /URL \[REDACTED\]/);
    assert.match(out, /\[REDACTED:pem_private_key\]/);
    assert.match(out, /SG=\[REDACTED\]/);
    assert.equal(out.includes(']]'), false, `corrupted double bracket in output: ${out}`);
    assert.equal(fixPathScreening.redactForDisplay(out), out, 'redactForDisplay must be idempotent');
  });

  it('guarantees canonical redaction even when scanCredentials exceeds its time budget', () => {
    const realNow = Date.now;
    let calls = 0;
    Date.now = () => {
      calls += 1;
      return calls === 1 ? 1000 : 1000 + 60000;
    };
    let out;
    try {
      out = fixPathScreening.redactForDisplay(
        `Leaked ${FIXTURES.anthropic} ${FIXTURES.gitlab} ${FIXTURES.huggingface} ${FIXTURES.gtmcp} Bearer ${FIXTURES.bearerToken} ${FIXTURES.redisUrl}`,
      );
    } finally {
      Date.now = realNow;
    }
    for (const secret of [
      FIXTURES.anthropic,
      FIXTURES.gitlab,
      FIXTURES.huggingface,
      FIXTURES.gtmcp,
      FIXTURES.bearerToken,
      'Sup3rS3cretPw',
    ]) {
      assert.equal(out.includes(secret), false, `tight-budget redactForDisplay leaked: ${secret}`);
    }
    assert.match(out, /\[REDACTED:anthropic_key\]/);
    assert.match(out, /\[REDACTED:gitlab_token\]/);
    assert.match(out, /\[REDACTED:huggingface_token\]/);
    assert.match(out, /\[REDACTED:gatetest_mcp_token\]/);
    assert.match(out, /\[REDACTED:url_credentials\]/);
  });

  it('handles non-string inputs and redacts secrets in describeScreenForLog file paths', () => {
    for (const bad of [null, undefined, 42, {}, []]) {
      assert.equal(fixPathScreening.redactForDisplay(bad), '');
    }
    const logLine = fixPathScreening.describeScreenForLog(
      `src/${FIXTURES.anthropic}/config.js`,
      { kind: 'credential', ids: ['anthropic-key'] },
    );
    assert.equal(logLine.includes(FIXTURES.anthropic), false);
    assert.match(logLine, /\[REDACTED:anthropic_key\]/);
    const cleanLog = fixPathScreening.describeScreenForLog('src/app/route.ts', { kind: 'clean', ids: [] });
    assert.equal(JSON.parse(cleanLog).file, 'src/app/route.ts');

    // Regression: >500-char PEM (complete and truncated) must be redacted BEFORE safePath truncation; null screen must not throw.
    const longBody = 'MIIEowIBAAKCAQEAtestkeybody0123456789ABCDEF'.repeat(16);
    const longPem = j('src/-----BEGIN RSA ', 'PRIVATE KEY-----\n', longBody, '\n-----END RSA ', 'PRIVATE KEY-----/a.js');
    assert.ok(longPem.length > 500);
    const pemLog = fixPathScreening.describeScreenForLog(longPem, { kind: 'credential', ids: ['pem'] });
    assert.equal(pemLog.includes('MIIEowIBAAKCAQEA'), false, `describeScreenForLog leaked PEM body: ${pemLog}`);
    assert.match(pemLog, /\[REDACTED:pem_private_key\]/);

    const truncPem = j('-----BEGIN RSA ', 'PRIVATE KEY-----\n', longBody);
    const truncLog = fixPathScreening.describeScreenForLog(truncPem, null);
    assert.equal(truncLog.includes('MIIEowIBAAKCAQEA'), false, `describeScreenForLog leaked truncated PEM: ${truncLog}`);
    assert.match(truncLog, /\[REDACTED:pem_private_key\]/);
    assert.equal(JSON.parse(truncLog).event, 'fix_output_screened');
  });

  it('control: preserves real express-package.json and normal review guidance byte-identical', () => {
    assert.equal(fixPathScreening.redactForDisplay(EXPRESS_PKG), EXPRESS_PKG);
    const guidance = 'Replace eval() with JSON.parse() in src/parser.js (line 42) and add schema validation.';
    assert.equal(fixPathScreening.redactForDisplay(guidance), guidance);
  });
});

describe('GT-S.17 Stage 6 — Surface 3: website/app/lib/db-fresh-connect.js', () => {
  it('redacts non-postgres canonical tokens in redactDbError and probeFreshConnection', async () => {
    const cases = [
      ['anthropic', `driver err ${FIXTURES.anthropic}`, FIXTURES.anthropic, /\[REDACTED:anthropic_key\]/],
      ['gitlab', `proxy rejected ${FIXTURES.gitlab}`, FIXTURES.gitlab, /\[REDACTED:gitlab_token\]/],
      ['huggingface', `hook failed ${FIXTURES.huggingface}`, FIXTURES.huggingface, /\[REDACTED:huggingface_token\]/],
      ['gtmcp', `mcp token ${FIXTURES.gtmcp}`, FIXTURES.gtmcp, /\[REDACTED:gatetest_mcp_token\]/],
      ['bearer', `upstream Bearer ${FIXTURES.bearerToken}`, FIXTURES.bearerToken, /\[REDACTED:auth_header\]/],
      ['redis', `cache fallback ${FIXTURES.redisUrl}`, 'Sup3rS3cretPw', /\[REDACTED:url_credentials\]/],
    ];
    for (const [label, msg, secret, marker] of cases) {
      const out = dbFreshConnect.redactDbError(new Error(msg), DB_URL);
      assert.equal(out.includes(secret), false, `${label} leaked in redactDbError: ${out}`);
      assert.match(out, marker, `${label} missing canonical marker: ${out}`);
    }

    // Secret straddling the 160-char slice cap must be scrubbed BEFORE slicing.
    const straddle = `${'a'.repeat(145)} ${FIXTURES.anthropic}`;
    const sliced = dbFreshConnect.redactDbError(new Error(straddle), DB_URL);
    assert.equal(sliced.length <= 160, true);
    assert.equal(sliced.includes('sk-ant-'), false, `straddling secret fragment leaked: ${sliced}`);

    // End-to-end probeFreshConnection with failing Client double.
    class LeakyClient {
      on() {}
      async connect() {
        throw new Error(`connect failed via ${FIXTURES.redisUrl} token ${FIXTURES.gitlab}`);
      }
      async end() {}
    }
    const probe = await dbFreshConnect.probeFreshConnection(DB_URL, { Client: LeakyClient });
    assert.equal(probe.ok, false);
    assert.equal(probe.message.includes('Sup3rS3cretPw'), false);
    assert.equal(probe.message.includes(FIXTURES.gitlab), false);
    assert.match(probe.message, /\[REDACTED:url_credentials\]/);
    assert.match(probe.message, /\[REDACTED:gitlab_token\]/);
  });

  it('prevents short-username token shattering, handles unencoded % passwords, truncated PEMs, and empty-user DSNs', () => {
    const shortUserUrl = j('postgres://', 'app', ':', 'mySecret99', '@db.internal:5432/gt');
    const shatterCases = [
      ['anthropic', j('sk', '-ant-api03-', 'app1234567890abcdef1234'), /\[REDACTED:anthropic_key\]/],
      ['gitlab', j('glpat', '-', 'app1234567890abcdef1234'), /\[REDACTED:gitlab_token\]/],
      ['huggingface', j('hf', '_', 'app1234567890abcdef1234'), /\[REDACTED:huggingface_token\]/],
      ['bearer', j('Bearer ', 'app1234567890abcdef1234'), /\[REDACTED:auth_header\]/],
    ];
    for (const [label, tok, marker] of shatterCases) {
      const out = dbFreshConnect.redactDbError(new Error(`err ${tok}`), shortUserUrl);
      assert.equal(out.includes('1234567890abcdef1234'), false, `${label} shattered/leaked: ${out}`);
      assert.match(out, marker, `${label} missing canonical marker: ${out}`);
    }

    const pctUrl = j('postgres://', 'gtuser', ':', '100%pw', '@db.internal.example:5432/gatetest');
    const pctOut = dbFreshConnect.redactDbError(
      new Error('auth failed for gtuser with 100%pw at db.internal.example'),
      pctUrl,
    );
    assert.equal(/gtuser|100%pw|db\.internal\.example/.test(pctOut), false, `unencoded % leaked: ${pctOut}`);

    const truncPem = j('tls err: -----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEAtruncatedBody99');
    const truncOut = dbFreshConnect.redactDbError(new Error(truncPem), DB_URL);
    assert.equal(truncOut.includes('MIIEowIBAAKCAQEAtruncatedBody99'), false, `truncated PEM leaked: ${truncOut}`);
    assert.match(truncOut, /\[REDACTED:pem_private_key\]/);

    const emptyUserDsn = j('cache failed ', 'redis://', ':', 'Sup3rS3cretPw', '@cache.internal:6379/0');
    const dsnOut = dbFreshConnect.redactDbError(new Error(emptyUserDsn), DB_URL);
    assert.equal(dsnOut.includes('Sup3rS3cretPw'), false, `empty-user DSN leaked: ${dsnOut}`);
    assert.match(dsnOut, /redis:\/\/\[REDACTED:url_credentials\]@cache\.internal:6379\/0/);
  });

  it('control: preserves clean PG errors and clean express-package.json excerpt without false redaction', () => {
    const cleanPg = 'FATAL: could not open shared memory segment "/PostgreSQL.123"';
    assert.equal(dbFreshConnect.redactDbError(new Error(cleanPg), DB_URL), cleanPg);
    const pkgExcerpt = EXPRESS_PKG.replace(/\s+/g, ' ').trim().slice(0, 120);
    assert.equal(dbFreshConnect.redactDbError(new Error(pkgExcerpt), DB_URL), pkgExcerpt);
  });
});
