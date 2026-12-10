'use strict';

// GT-S.17 / ADR-030 Stage 5 — Canonical Redactor Wiring Control-Pair Tests.
// Covers all 6 Stage 5 surfaces (sentry-scrubber, public-status, medic/propose,
// scan-telemetry, ci-adapter-reports, estate-daily-intake) with planted-secret
// + clean-control pairs. Secret fixtures are joined dynamically.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { scrubEvent, scrubBreadcrumb, scrubRequest, scrubObject } = require('../website/app/lib/sentry-scrubber');
const { redactIfLeaky, UNKNOWN_DETAIL } = require('../website/app/lib/public-status');
const { proposeDraftPr } = require('../website/app/lib/medic/propose');
const scanTelemetry = require('../src/core/scan-telemetry');
const { redactSecrets, formatBitbucketCodeInsights, formatPreCommitHookVerdict } = require('../src/core/ci-adapter-reports');
const { formatSubmitFailure, SUBMIT_FAILURE_EXIT_CODE } = require('../src/core/estate-daily-intake');

const j = (...parts) => parts.join('');
const FIXTURES = Object.freeze({
  anthropic: j('sk', '-ant-api03-', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'),
  openai: j('sk', '-proj-', 'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6'),
  github: j('ghp', '_', '1234567890abcdef1234567890abcdef'),
  gitlab: j('glpat', '-', 'AbCdEf1234567890GhIjKlMn'),
  aws: j('AK', 'IA', '1234567890ABCDEF'),
  npm: j('npm', '_', 'AbCdEf1234567890GhIjKlMnOpQr'),
  slack: j('xoxb', '-', '1234567890-abcdef123456'),
  google: j('AIza', 'SyA1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q'),
  gtmcp: j('gtmcp', '_', '9f8e7d6c5b4a3210'),
  gtes: j('gtes', '_', 'estateSecretToken987654'),
  jwt: j('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiJ1c2VyMSJ9', '.', 'sigAbc123XYZ'),
  dbUrl: j('postgresql://', 'dbadmin', ':', 'Sup3rS3cretPw', '@db.internal:5432/prod'),
  pem: j('-----BEGIN RSA ', 'PRIVATE KEY-----\nMIIEowIBAAKCAQEAtestkeybody\n-----END RSA ', 'PRIVATE KEY-----'),
});

describe('GT-S.17 Stage 5 — Surface 1: website/app/lib/sentry-scrubber.js', () => {
  it('redacts canonical secrets across every Sentry event field while preserving sensitive-key & oversize markers', () => {
    const big = 'z'.repeat(5 * 1024);
    const event = {
      message: `API failed with ${FIXTURES.anthropic}`,
      logentry: { message: `gh auth ${FIXTURES.github}`, formatted: `aws ${FIXTURES.aws}`, params: [FIXTURES.npm, 'ok-param'] },
      exception: {
        values: [{
          type: 'Error',
          value: `connect failed for ${FIXTURES.dbUrl}`,
          stacktrace: {
            frames: [{
              filename: 'app/api/route.ts',
              context_line: `const k = "${FIXTURES.openai}";`,
              pre_context: [`// key ${FIXTURES.google}`, 'const ok = 1;'],
              post_context: [`return "${FIXTURES.npm}";`],
              vars: { body: 'customer-code', huge: big, note: `token=${FIXTURES.gitlab}`, ok: 'benign-local' },
            }],
          },
        }],
      },
      extra: { nested: { info: `mcp ${FIXTURES.gtmcp}` }, items: [FIXTURES.anthropic, big, 'safe-item'] },
      contexts: { runtime: { detail: `jwt ${FIXTURES.jwt}` } },
      tags: { hint: `slack ${FIXTURES.slack}`, env: 'prod' },
      request: {
        url: FIXTURES.dbUrl,
        query_string: `k=${FIXTURES.github}`,
        headers: { authorization: `Bearer ${FIXTURES.jwt}`, 'x-trace': `key ${FIXTURES.anthropic}`, 'content-type': 'application/json' },
      },
      breadcrumbs: [
        { type: 'http', message: `called upstream with ${FIXTURES.anthropic}`, data: { detail: `using ${FIXTURES.github}`, ok: 'clean' } },
        { type: 'info', message: big },
      ],
    };

    const out = scrubEvent(event);
    const wire = JSON.stringify(out);
    for (const secret of [
      FIXTURES.anthropic, FIXTURES.openai, FIXTURES.github, FIXTURES.gitlab,
      FIXTURES.aws, FIXTURES.npm, FIXTURES.slack, FIXTURES.google,
      FIXTURES.gtmcp, FIXTURES.jwt, 'Sup3rS3cretPw',
    ]) {
      assert.equal(wire.includes(secret), false, `Sentry event leaked secret: ${secret}`);
    }
    assert.match(out.message, /\[REDACTED:anthropic_key\]/);
    assert.match(out.logentry.message, /\[REDACTED:github_token\]/);
    assert.match(out.logentry.formatted, /\[REDACTED:aws_access_key\]/);
    assert.match(out.exception.values[0].value, /\[REDACTED:url_credentials\]/);
    const frame = out.exception.values[0].stacktrace.frames[0];
    assert.equal(frame.vars.body, '[redacted: sensitive]');
    assert.match(frame.vars.huge, /^\[redacted: oversize \d+ KB\]$/);
    assert.match(frame.vars.note, /\[REDACTED:gitlab_token\]/);
    assert.equal(frame.vars.ok, 'benign-local');
    assert.match(frame.context_line, /\[REDACTED:openai_key\]/);
    assert.match(frame.pre_context[0], /\[REDACTED:google_api_key\]/);
    assert.equal(frame.pre_context[1], 'const ok = 1;');
    assert.match(frame.post_context[0], /\[REDACTED:npm_token\]/);
    assert.match(out.extra.nested.info, /\[REDACTED:gatetest_mcp_token\]/);
    assert.match(out.extra.items[0], /\[REDACTED:anthropic_key\]/);
    assert.match(out.extra.items[1], /^\[redacted: oversize \d+ KB\]$/);
    assert.equal(out.extra.items[2], 'safe-item');
    assert.equal(out.request.headers.authorization, '[redacted: sensitive]');
    assert.match(out.request.headers['x-trace'], /\[REDACTED:anthropic_key\]/);
    assert.equal(out.request.headers['content-type'], 'application/json');
    assert.match(out.breadcrumbs[0].message, /\[REDACTED:anthropic_key\]/);
    assert.match(out.breadcrumbs[1].message, /^\[redacted: oversize \d+ KB\]$/);

    // Regression: object-shaped named logentry.params (Sentry LogEntry schema).
    const namedParams = scrubEvent({
      logentry: { message: 'Named', params: { keyHint: FIXTURES.anthropic, body: 'cust-code', safe: 'ok' } },
    });
    assert.equal(JSON.stringify(namedParams).includes(FIXTURES.anthropic), false);
    assert.match(namedParams.logentry.params.keyHint, /\[REDACTED:anthropic_key\]/);
    assert.equal(namedParams.logentry.params.body, '[redacted: sensitive]');
    assert.equal(namedParams.logentry.params.safe, 'ok');
  });

  it('control: leaves clean benign Sentry events, requests, objects, and breadcrumbs untouched', () => {
    const clean = {
      message: 'Scan timed out after 30s',
      logentry: { message: 'Worker started', formatted: 'Worker started on slot 2' },
      exception: {
        values: [{
          type: 'RangeError', value: 'Maximum depth exceeded',
          stacktrace: { frames: [{ context_line: 'return computeScore(items);', pre_context: ['const items = list.slice(0, 10);'], post_context: ['}'], vars: { count: 10, label: 'quick-suite' } }] },
        }],
      },
      extra: { notes: ['alpha', 'beta'] },
      tags: { surface: 'web' },
      request: { url: 'https://gatetest.io/api/status', query_string: 'format=json', headers: { accept: 'application/json' } },
      breadcrumbs: [{ type: 'info', message: 'Route matched', data: { step: 'validate' } }],
    };
    const copy = structuredClone(clean);
    const out = scrubEvent(clean);
    assert.deepEqual(out, copy);
    assert.deepEqual(scrubBreadcrumb({ type: 'info', message: 'ok', data: { k: 'v' } }), { type: 'info', message: 'ok', data: { k: 'v' } });
    assert.deepEqual(scrubRequest({ url: '/api/health', query_string: 'v=1' }), { url: '/api/health', query_string: 'v=1' });
    assert.deepEqual(scrubObject({ arr: ['one', 'two'] }), { arr: ['one', 'two'] });
  });
});

describe('GT-S.17 Stage 5 — Surface 2: website/app/lib/public-status.js', () => {
  it('replaces canonical secrets wholesale with UNKNOWN_DETAIL and preserves benign status copy', () => {
    for (const secret of [
      `provider rejected ${FIXTURES.anthropic}`, `key ${FIXTURES.aws} invalid`, `token ${FIXTURES.gitlab} expired`,
      `registry ${FIXTURES.npm}`, `session ${FIXTURES.jwt}`, `mcp ${FIXTURES.gtmcp}`, FIXTURES.pem,
    ]) {
      assert.equal(redactIfLeaky(secret), UNKNOWN_DETAIL, `must replace: ${secret}`);
    }
    for (const benign of [
      'Serving requests on version 1.61.1.', '4 queued, 2 running, none stuck.',
      'Last delivery accepted 3 min ago.', 'Checkout and subscription updates working.',
    ]) {
      assert.equal(redactIfLeaky(benign), benign);
    }
  });
});

describe('GT-S.17 Stage 5 — Surface 3: website/app/lib/medic/propose.js', () => {
  const PATCH = '--- a/f.txt\n+++ b/f.txt\n@@ -1 +1 @@\n-a\n+b\n';
  const REPO = { owner: 'ccantynz', repo: 'gatetest', slug: 'ccantynz/gatetest' };

  function makeHost() {
    const captured = { commitMessage: null, title: null, body: null };
    const client = {
      createBranch: async () => ({ status: 201, data: {} }),
      fetchFileSha: async () => null,
      upsertFile: async (_o, _r, _p, _c, msg) => { captured.commitMessage = msg; return { status: 201, data: {} }; },
      openPullRequest: async (_o, _r, title, body) => {
        captured.title = title;
        captured.body = body;
        return { status: 201, data: { html_url: 'https://example.test/pr/9' } };
      },
      webBase: 'https://example.test',
    };
    return { host: { client, token: 't', baseSha: 'abc', defaultBranch: 'main' }, captured };
  }

  it('redacts secrets in title, body, and commitMessage before opening a draft PR', async () => {
    const { host, captured } = makeHost();
    const res = await proposeDraftPr(host, REPO, {
      repoPath: 'f.txt',
      content: 'a\n',
      patch: PATCH,
      branch: 'medic/surgeon/99-fix',
      title: `Fix crash with ${FIXTURES.anthropic}`,
      commitMessage: `medic: patch using ${FIXTURES.aws}`,
      body: `Diagnosis saw ${FIXTURES.github} and ${FIXTURES.dbUrl}`,
    });
    assert.equal(res.ok, true);
    for (const secret of [FIXTURES.anthropic, FIXTURES.aws, FIXTURES.github, 'Sup3rS3cretPw']) {
      assert.equal(`${captured.title}\n${captured.commitMessage}\n${captured.body}`.includes(secret), false);
    }
    assert.match(captured.title, /\[REDACTED:anthropic_key\]/);
    assert.match(captured.commitMessage, /\[REDACTED:aws_access_key\]/);
    assert.match(captured.body, /\[REDACTED:github_token\]/);
    assert.match(captured.body, /\[REDACTED:url_credentials\]/);
  });

  it('control: preserves benign title, body, and commitMessage verbatim', async () => {
    const { host, captured } = makeHost();
    const title = 'medic: guard null user in route handler';
    const commitMessage = 'medic(surgeon): guard null user';
    const body = 'Added optional chaining before reading user.id.';
    const res = await proposeDraftPr(host, REPO, {
      repoPath: 'f.txt', content: 'a\n', patch: PATCH, branch: 'medic/surgeon/100-fix', title, commitMessage, body,
    });
    assert.equal(res.ok, true);
    assert.equal(captured.title, title);
    assert.equal(captured.commitMessage, commitMessage);
    assert.equal(captured.body, body);
  });
});

describe('GT-S.17 Stage 5 — Surface 4: src/core/scan-telemetry.js', () => {
  let savedOptOut;
  beforeEach(() => { savedOptOut = process.env.GATETEST_NO_TELEMETRY; delete process.env.GATETEST_NO_TELEMETRY; });
  afterEach(() => {
    if (savedOptOut === undefined) delete process.env.GATETEST_NO_TELEMETRY;
    else process.env.GATETEST_NO_TELEMETRY = savedOptOut;
  });

  it('redacts secrets in custom module names & suppressedRules before writing memory/JSONL while preserving benign fields', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s17-tel-'));
    const jsonl = path.join(dir, 'scan-findings.jsonl');
    try {
      assert.match(scanTelemetry._sanitiseModuleName(`custom-${FIXTURES.anthropic}`), /\[REDACTED:anthropic_key\]/);
      assert.equal(scanTelemetry._sanitiseModuleName('secrets'), 'secrets');

      // Regression: _sanitiseSuppressedRules deeply redacts extra string/object fields & record write uses redactObject before JSON.stringify.
      const supClean = scanTelemetry._sanitiseSuppressedRules([
        { module: 'secrets', ruleKey: 'secrets:aws-key', pattern: 'tests/**', reason: `saw ${FIXTURES.github}`, extra: { k: FIXTURES.aws, ok: 'benign' } },
      ]);
      assert.equal(JSON.stringify(supClean).includes(FIXTURES.github), false);
      assert.equal(JSON.stringify(supClean).includes(FIXTURES.aws), false);
      assert.match(supClean[0].reason, /\[REDACTED:github_token\]/);
      assert.match(supClean[0].extra.k, /\[REDACTED:aws_access_key\]/);
      assert.equal(supClean[0].extra.ok, 'benign');
      assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'scan-telemetry.js'), 'utf8'), /JSON\.stringify\(redactObject\(record\)\)/);

      const summary = {
        gateStatus: 'BLOCKED',
        duration: 420,
        suite: 'quick',
        checks: { errors: 1, warnings: 0 },
        results: [
          { module: 'secrets', status: 'failed', errors: 1, warnings: 0, softErrors: 0, checks: [] },
          { module: `mod-${FIXTURES.github}`, status: 'failed', errors: 1, warnings: 0, softErrors: 0, checks: [] },
        ],
        suppressedRules: [
          { module: 'secrets', ruleKey: `rule-${FIXTURES.anthropic}`, pattern: `ignore ${FIXTURES.dbUrl}` },
          { module: 'secrets', ruleKey: 'secrets:aws-key', pattern: 'tests/fixtures/**' },
        ],
      };

      const res = scanTelemetry.recordScanFindings(summary, { source: 'cli', projectRoot: dir, filePath: jsonl });
      assert.equal(res.recorded, true);

      const line = fs.readFileSync(jsonl, 'utf8').trim();
      const parsed = JSON.parse(line);
      assert.equal(parsed.gateStatus, 'BLOCKED');
      assert.equal(parsed.durationMs, 420);
      assert.equal(parsed.modules.length, 1);
      assert.equal(parsed.modules[0].name, 'secrets');
      assert.equal(line.includes(FIXTURES.github), false);
      assert.equal(line.includes(FIXTURES.anthropic), false);

      const memPath = path.join(dir, '.gatetest', 'memory.json');
      if (fs.existsSync(memPath)) {
        const memRaw = fs.readFileSync(memPath, 'utf8');
        assert.equal(memRaw.includes(FIXTURES.github), false, 'memory.json leaked github token');
        assert.equal(memRaw.includes(FIXTURES.anthropic), false, 'memory.json leaked anthropic key');
        assert.equal(memRaw.includes('Sup3rS3cretPw'), false, 'memory.json leaked db password');
        assert.ok(memRaw.includes('tests/fixtures/**'), 'benign suppression pattern must be preserved');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GT-S.17 Stage 5 — Surface 5: src/core/ci-adapter-reports.js', () => {
  it('redacts canonical secrets (Anthropic, Google, MCP, PEM, URL creds, JWT) and preserves benign findings', () => {
    const dirty = `Found ${FIXTURES.anthropic} ${FIXTURES.google} ${FIXTURES.gtmcp} ${FIXTURES.jwt} ${FIXTURES.dbUrl}\n${FIXTURES.pem}`;
    const cleaned = redactSecrets(dirty);
    for (const secret of [FIXTURES.anthropic, FIXTURES.google, FIXTURES.gtmcp, FIXTURES.jwt, 'Sup3rS3cretPw', 'MIIEowIBAAKCAQEAtestkeybody']) {
      assert.equal(cleaned.includes(secret), false, `ci-adapter leaked: ${secret}`);
    }
    assert.match(cleaned, /\[REDACTED:anthropic_key\]/);
    assert.match(cleaned, /\[REDACTED:google_api_key\]/);
    assert.match(cleaned, /\[REDACTED:gatetest_mcp_token\]/);
    assert.match(cleaned, /\[REDACTED:jwt\]/);
    assert.match(cleaned, /\[REDACTED:url_credentials\]/);
    assert.match(cleaned, /\[REDACTED:pem_private_key\]/);

    const benign = 'Unused helper variable in src/util.js';
    assert.equal(redactSecrets(benign), benign);

    const bb = formatBitbucketCodeInsights({
      gateStatus: 'BLOCKED', blockingCount: 1, warningCount: 0, notCheckedCount: 0, unparsedFiles: 0,
      findings: [{ ruleId: 'sec:key', severity: 'high', file: 'src/a.js', line: 3, message: `Key ${FIXTURES.anthropic}`, blocking: true }],
    });
    assert.equal(bb.annotations[0].summary.includes(FIXTURES.anthropic), false);
    assert.match(bb.annotations[0].summary, /\[REDACTED:anthropic_key\]/);

    const pc = formatPreCommitHookVerdict({
      gateStatus: 'PASSED', blockingCount: 0, warningCount: 1, notCheckedCount: 0, unparsedFiles: 0,
      findings: [{ ruleId: 'lint:unused', severity: 'low', file: 'src/util.js', line: 12, message: benign, blocking: false }],
    });
    assert.ok(pc.summary.includes(benign));

    // Regression: compound tokens (canonical prefix + trailing secret tail) never leak tail.
    for (const [input, expected] of [
      [`Bearer ${FIXTURES.github}.extraSecret123`, 'Bearer [REDACTED]'],
      [`Bearer ${FIXTURES.github}:extraSecret123`, 'Bearer [REDACTED]'],
      [`password=${FIXTURES.github}.extraSecret123`, 'password=[REDACTED]'],
      [`token="${FIXTURES.anthropic}:secretTail"`, 'token=[REDACTED]'],
    ]) {
      const out = redactSecrets(input);
      assert.equal(out, expected, `compound input failed: ${input} -> ${out}`);
      assert.equal(out.includes('extraSecret123') || out.includes('secretTail'), false);
    }
    assert.equal(redactSecrets(`Bearer ${FIXTURES.github} ok`), 'Bearer [REDACTED:github_token] ok');
    // Regression: key=value assignments with canonical tokens emit [REDACTED] and stay idempotent.
    assert.equal(redactSecrets(`Leaked token=${FIXTURES.github}`), 'Leaked token=[REDACTED]');
    assert.equal(redactSecrets(`token="${FIXTURES.github}"`), 'token=[REDACTED]');
    assert.equal(redactSecrets('Leaked token=[REDACTED]'), 'Leaked token=[REDACTED]');
  });
});

describe('GT-S.17 Stage 5 — Surface 6: src/core/estate-daily-intake.js', () => {
  it('redacts canonical secrets alongside gtes_/query-param tokens and preserves benign rejection reasons', () => {
    const dirty = formatSubmitFailure({
      accepted: false,
      statusCode: 502,
      code: 'upstream-error',
      detail: `anth=${FIXTURES.anthropic} gtes=${FIXTURES.gtes} gh=${FIXTURES.github} aws=${FIXTURES.aws} db=${FIXTURES.dbUrl} jwt=${FIXTURES.jwt}`,
    });
    assert.equal(dirty.exitCode, SUBMIT_FAILURE_EXIT_CODE);
    assert.equal(dirty.ok, false);
    for (const secret of [FIXTURES.anthropic, FIXTURES.gtes, FIXTURES.github, FIXTURES.aws, 'Sup3rS3cretPw', FIXTURES.jwt]) {
      assert.equal(dirty.message.includes(secret), false, `estate-daily-intake leaked: ${secret}`);
    }
    assert.match(dirty.message, /\[REDACTED:anthropic_key\]/);
    assert.match(dirty.message, /\[REDACTED:github_token\]/);
    assert.match(dirty.message, /\[REDACTED:aws_access_key\]/);
    assert.match(dirty.message, /\[REDACTED:url_credentials\]/);
    assert.match(dirty.message, /\[REDACTED:jwt\]/);
    assert.match(dirty.message, /\[redacted-key\]/);

    const benign = formatSubmitFailure({
      accepted: false, statusCode: 403, code: 'repo-not-in-scope',
      detail: 'token repo scope does not match submission repo',
    });
    assert.equal(benign.exitCode, SUBMIT_FAILURE_EXIT_CODE);
    assert.equal(benign.message, 'SUBMIT: REJECTED 403 repo-not-in-scope (token repo scope does not match submission repo)');

    // Regression: compound Bearer tokens with trailing secret tails never leak tail.
    for (const raw of [`Bearer ${FIXTURES.github}:extraSecret123`, `Bearer ${FIXTURES.github}.extraSecret123`]) {
      const res = formatSubmitFailure(raw);
      assert.equal(res.message.includes(FIXTURES.github) || res.message.includes('extraSecret123'), false, res.message);
    }
    assert.match(formatSubmitFailure(`Bearer ${FIXTURES.github} retry-later`).message, /\[REDACTED:github_token\] retry-later$/);
  });
});
