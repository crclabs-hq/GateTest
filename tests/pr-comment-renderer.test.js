'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const {
  STICKY_COMMENT_MARKER,
  GITHUB_COMMENT_MAX_CHARS,
  GITHUB_ANNOTATIONS_BATCH_LIMIT,
  stripControlChars,
  escapeMarkdown,
  normalizeScanResult,
  renderMarkdownSummary,
  formatGitHubCheckAnnotations,
  formatGitLabCodeQuality,
  formatBitbucketCodeInsights,
  formatAzureDevOpsThreads,
} = require('../src/core/pr-comment-renderer');

const SAMPLE_COMMIT = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
const SAMPLE_DIGEST = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

const BLOCKED_SCAN = {
  repository: 'acme/checkout-service',
  commitSha: SAMPLE_COMMIT,
  findings: [
    {
      ruleId: 'taint:sql-query',
      file: 'src/api/orders.js',
      line: 42,
      endLine: 45,
      cwe: 'CWE-89',
      severity: 'critical',
      standing: 'blocking',
      message: 'Unsanitized query parameter concatenated into SQL query',
      suggestion: 'Use parameterized SQL placeholders with bound arguments.',
    },
    {
      ruleId: 'ast-auth:missing-guard',
      file: 'src/api/admin.js',
      line: 18,
      cwe: '862',
      severity: 'error',
      blocking: true,
      message: 'Admin endpoint lacks session authentication check',
      fix: 'Require verified admin session middleware before executing handler.',
    },
    {
      ruleId: 'hygiene:weak-header',
      file: 'src/http/headers.js',
      line: 9,
      severity: 'warning',
      standing: 'advisory',
      message: 'Strict-Transport-Security max-age is shorter than 1 year',
      suggestion: 'Increase HSTS max-age to 31536000 seconds.',
    },
  ],
  notCheckedModules: [],
};

const CLEAN_SCAN = {
  repository: 'acme/clean-service',
  commitSha: SAMPLE_COMMIT,
  verdict: 'PASSED',
  findings: [],
  notCheckedModules: [],
};

describe('pr-comment-renderer — four-state honesty (PASSED, BLOCKED, ADVISORY, NOT CHECKED)', () => {
  it('renders clean PASSED scan honestly across all 5 VCS formatters', () => {
    const md = renderMarkdownSummary(CLEAN_SCAN);
    assert.ok(md.startsWith(`${STICKY_COMMENT_MARKER}\n`));
    assert.match(md, /## GateTest Sovereign Gate: `PASSED`/);
    assert.doesNotMatch(md, /NOT CHECKED — Verification Gaps/);
    assert.doesNotMatch(md, /### Blocking Findings/);

    const gh = formatGitHubCheckAnnotations(CLEAN_SCAN);
    assert.equal(gh.verdict, 'PASSED');
    assert.equal(gh.conclusion, 'success');
    assert.deepEqual(gh.annotations, []);
    assert.deepEqual(gh.batches, []);

    const gl = formatGitLabCodeQuality(CLEAN_SCAN);
    assert.deepEqual(gl, []);

    const bb = formatBitbucketCodeInsights(CLEAN_SCAN);
    assert.equal(bb.reportType, 'SECURITY');
    assert.equal(bb.result, 'PASS');
    assert.equal(bb.verdict, 'PASSED');
    assert.deepEqual(bb.annotations, []);

    const ado = formatAzureDevOpsThreads(CLEAN_SCAN);
    assert.deepEqual(ado, []);
  });

  it('renders ADVISORY verdict when only non-blocking warnings exist', () => {
    const advisoryScan = {
      repository: 'acme/docs-api',
      findings: [
        {
          ruleId: 'hygiene:log-level',
          file: 'src/logger.js',
          line: 12,
          severity: 'info',
          standing: 'advisory',
          message: 'Verbose debug logging enabled by default',
        },
      ],
      notCheckedModules: [],
    };
    const md = renderMarkdownSummary(advisoryScan);
    assert.match(md, /## GateTest Sovereign Gate: `ADVISORY`/);
    assert.match(md, /<details><summary>Advisory Findings \(1\)<\/summary>/);
    assert.doesNotMatch(md, /`PASSED`/);

    const gh = formatGitHubCheckAnnotations(advisoryScan);
    assert.equal(gh.verdict, 'ADVISORY');
    assert.equal(gh.conclusion, 'neutral');
    assert.equal(gh.annotations[0].annotation_level, 'notice');

    const bb = formatBitbucketCodeInsights(advisoryScan);
    assert.equal(bb.verdict, 'ADVISORY');
    assert.equal(bb.result, 'PASS');

    const ado = formatAzureDevOpsThreads(advisoryScan);
    assert.equal(ado.length, 1);
    assert.equal(ado[0].status, 'closed');
  });

  it('NEVER claims PASSED when notCheckedModules is non-empty or scan is incomplete/errored', () => {
    const partialScan = {
      verdict: 'PASSED',
      findings: [],
      notCheckedModules: [
        { module: 'ast-php', reason: 'PHP parser timed out on oversized archive' },
        'license-graph',
      ],
    };
    const md = renderMarkdownSummary(partialScan);
    assert.match(md, /## GateTest Sovereign Gate: `NOT CHECKED`/);
    assert.doesNotMatch(md, /## GateTest Sovereign Gate: `PASSED`/);
    assert.match(md, /### NOT CHECKED — Verification Gaps/);
    assert.ok(md.includes('ast-php'));
    assert.ok(md.includes('license-graph'));

    const gh = formatGitHubCheckAnnotations(partialScan);
    assert.equal(gh.verdict, 'NOT CHECKED');
    assert.equal(gh.conclusion, 'action_required');

    const gl = formatGitLabCodeQuality(partialScan);
    assert.equal(gl.length, 1);
    assert.equal(gl[0].check_name, 'gatetest:not-checked');
    assert.equal(gl[0].severity, 'major');

    const bb = formatBitbucketCodeInsights(partialScan);
    assert.equal(bb.verdict, 'NOT CHECKED');
    assert.equal(bb.result, 'FAIL');

    const ado = formatAzureDevOpsThreads(partialScan);
    assert.equal(ado.length, 1);
    assert.equal(ado[0].status, 'active');
    assert.match(ado[0].comments[0].content, /NOT CHECKED/);

    // Null / errored / empty scan results also fail closed to NOT CHECKED
    assert.equal(normalizeScanResult(null).verdict, 'NOT CHECKED');
    assert.equal(normalizeScanResult({}).verdict, 'NOT CHECKED');
    assert.equal(normalizeScanResult({ findings: [], errored: true, error: 'worker OOM' }).verdict, 'NOT CHECKED');
    assert.equal(normalizeScanResult({ findings: [], incomplete: true }).verdict, 'NOT CHECKED');
  });
});

describe('pr-comment-renderer — positive controls across all 5 VCS platforms', () => {
  it('renders unified Markdown summary with sticky marker, DSSE attestation, blocking table, and collapsible advisories', () => {
    const dssePayload = Buffer.from(JSON.stringify({ _type: 'https://in-toto.io/Statement/v1', predicate: { verdict: 'BLOCKED' } }), 'utf8').toString('base64');
    const expectedDigest = crypto.createHash('sha256').update(Buffer.from(dssePayload, 'base64').toString('utf8'), 'utf8').digest('hex');
    const md = renderMarkdownSummary(BLOCKED_SCAN, {
      attestation: {
        payloadType: 'application/vnd.in-toto+json',
        payload: dssePayload,
        signatures: [{ keyid: 'ed25519-key-99aabbcc', sig: 'AAAA' }],
      },
    });
    assert.ok(md.startsWith(`${STICKY_COMMENT_MARKER}\n`));
    assert.match(md, /## GateTest Sovereign Gate: `BLOCKED`/);
    assert.ok(md.includes(`sha256:${expectedDigest}`));
    assert.ok(md.includes('ed25519-key-99aabbcc'));
    assert.ok(md.includes('`src/api/orders.js:42`'));
    assert.ok(md.includes('`taint:sql-query`'));
    assert.ok(md.includes('`CWE-89`'));
    assert.ok(md.includes('`CWE-862`'));
    assert.ok(md.includes('Use parameterized SQL placeholders'));
    assert.match(md, /<details><summary>Advisory Findings \(1\)<\/summary>/);
    // Deterministic output check
    assert.equal(md, renderMarkdownSummary(BLOCKED_SCAN, {
      attestation: {
        payloadType: 'application/vnd.in-toto+json',
        payload: dssePayload,
        signatures: [{ keyid: 'ed25519-key-99aabbcc', sig: 'AAAA' }],
      },
    }));
  });

  it('formats GitHub Checks API annotations with exact contract fields', () => {
    const gh = formatGitHubCheckAnnotations(BLOCKED_SCAN);
    assert.equal(gh.verdict, 'BLOCKED');
    assert.equal(gh.conclusion, 'failure');
    assert.equal(gh.total, 3);
    assert.equal(gh.truncated, false);
    assert.equal(gh.annotations.length, 3);
    const first = gh.annotations[0];
    assert.equal(first.path, 'src/api/orders.js');
    assert.equal(first.start_line, 42);
    assert.equal(first.end_line, 45);
    assert.equal(first.annotation_level, 'failure');
    assert.match(first.title, /taint:sql-query.*CWE-89/);
    assert.match(first.message, /parameterized SQL/);
    assert.equal(gh.annotations[2].annotation_level, 'warning');
  });

  it('formats GitLab CI Code Quality JSON report with deterministic SHA-256 fingerprints', () => {
    const gl = formatGitLabCodeQuality(BLOCKED_SCAN);
    assert.equal(gl.length, 3);
    assert.equal(gl[0].check_name, 'taint:sql-query');
    assert.equal(gl[0].severity, 'blocker');
    assert.match(gl[0].fingerprint, /^[0-9a-f]{64}$/);
    assert.deepEqual(gl[0].location, { path: 'src/api/orders.js', lines: { begin: 42 } });
    assert.equal(gl[1].severity, 'critical');
    assert.equal(gl[2].severity, 'minor');
    // Fingerprints are unique and deterministic across calls
    assert.deepEqual(gl, formatGitLabCodeQuality(BLOCKED_SCAN));
    assert.equal(new Set(gl.map((x) => x.fingerprint)).size, 3);
  });

  it('formats Bitbucket Code Insights report + annotations payload with DSSE metadata', () => {
    const bb = formatBitbucketCodeInsights(BLOCKED_SCAN, {
      attestation: { digest: SAMPLE_DIGEST, keyId: 'ed25519-bb-key' },
    });
    assert.equal(bb.reportType, 'SECURITY');
    assert.equal(bb.result, 'FAIL');
    assert.equal(bb.verdict, 'BLOCKED');
    assert.equal(bb.annotations.length, 3);
    assert.equal(bb.annotations[0].severity, 'CRITICAL');
    assert.equal(bb.annotations[0].annotation_type, 'VULNERABILITY');
    assert.equal(bb.annotations[0].path, 'src/api/orders.js');
    assert.equal(bb.annotations[0].line, 42);
    assert.ok(bb.data.some((d) => d.title === 'DSSE Digest' && d.value === `sha256:${SAMPLE_DIGEST}`));
    assert.ok(bb.data.some((d) => d.title === 'Attestation Key ID' && d.value === 'ed25519-bb-key'));
  });

  it('formats Azure DevOps PR comment threads with leading-slash filePath and rightFileStart', () => {
    const threads = formatAzureDevOpsThreads(BLOCKED_SCAN);
    assert.equal(threads.length, 3);
    assert.equal(threads[0].status, 'active');
    assert.equal(threads[0].threadContext.filePath, '/src/api/orders.js');
    assert.deepEqual(threads[0].threadContext.rightFileStart, { line: 42, offset: 1 });
    assert.deepEqual(threads[0].threadContext.rightFileEnd, { line: 45, offset: 1 });
    assert.equal(threads[0].comments.length, 1);
    assert.match(threads[0].comments[0].content, /taint:sql-query/);
    assert.equal(threads[2].status, 'closed');
  });
});

describe('pr-comment-renderer — XSS, HTML, Markdown, control-char, and dangerous URI sanitization', () => {
  it('neutralizes <script>, raw HTML tags, javascript:/data: links, ANSI escapes, and BiDi chars across all formatters', () => {
    const evilScan = {
      repository: 'acme/<script>alert(1)</script>',
      findings: [
        {
          ruleId: 'xss:<img src=x onerror=alert(1)>',
          file: 'src/<script>/evil|file.js',
          line: 7,
          severity: 'critical',
          blocking: true,
          message: '\x1b[31mClick [here](javascript:alert(1)) or data:text/html,<script>evil()</script>\u202e',
          fix: 'Avoid <svg onload=alert(2)> and (data:text/html;base64,PHNjcmlwdD4=) | break',
        },
      ],
      notCheckedModules: [],
    };

    assert.equal(stripControlChars('\x1b[31mhi\x00\u202e'), 'hi');
    const escaped = escapeMarkdown('<script>alert(1)</script> [x](javascript:alert(1)) | cell');
    assert.equal(escaped.includes('<script>'), false);
    assert.equal(/javascript\s*:/i.test(escaped), false);
    assert.ok(escaped.includes('\\|'));

    const md = renderMarkdownSummary(evilScan);
    assert.equal(md.includes('<script>'), false);
    assert.equal(md.includes('<img '), false);
    assert.equal(md.includes('<svg '), false);
    assert.equal(/javascript\s*:/i.test(md), false);
    assert.equal(/data\s*:\s*text\/html/i.test(md), false);
    assert.equal(md.includes('\x1b'), false);
    assert.equal(md.includes('\u202e'), false);

    const gh = formatGitHubCheckAnnotations(evilScan);
    assert.equal(gh.annotations[0].message.includes('<script>'), false);
    assert.equal(/javascript\s*:/i.test(gh.annotations[0].message), false);
    assert.equal(gh.annotations[0].path.includes('<script>'), false);

    const gl = formatGitLabCodeQuality(evilScan);
    assert.equal(gl[0].description.includes('<script>'), false);
    assert.equal(/javascript\s*:/i.test(gl[0].description), false);

    const bb = formatBitbucketCodeInsights(evilScan);
    assert.equal(bb.annotations[0].summary.includes('<script>'), false);
    assert.equal(/javascript\s*:/i.test(bb.annotations[0].summary), false);

    const ado = formatAzureDevOpsThreads(evilScan);
    assert.equal(ado[0].comments[0].content.includes('<script>'), false);
    assert.equal(/javascript\s*:/i.test(ado[0].comments[0].content), false);
  });
});

describe('pr-comment-renderer — deterministic truncation and GitHub 50-annotation batch cap', () => {
  it('caps oversized Markdown comments strictly below 65,536 chars with deterministic truncation notice', () => {
    const findings = [];
    for (let i = 0; i < 400; i += 1) {
      findings.push({
        ruleId: `taint:rule-${String(i).padStart(3, '0')}`,
        file: `src/services/module-${String(i).padStart(3, '0')}/handler.js`,
        line: i + 1,
        cwe: 'CWE-89',
        severity: i < 250 ? 'critical' : 'warning',
        blocking: i < 250,
        message: `Detailed deterministic security finding #${i}: ${'unsafe-query-segment '.repeat(12)}`,
        fix: `Apply parameterized query refactor #${i}: ${'bound-placeholder-fix '.repeat(10)}`,
      });
    }
    const bigScan = { findings, notCheckedModules: [] };
    const md = renderMarkdownSummary(bigScan);
    assert.ok(md.length < GITHUB_COMMENT_MAX_CHARS, `expected < ${GITHUB_COMMENT_MAX_CHARS}, got ${md.length}`);
    assert.ok(md.startsWith(`${STICKY_COMMENT_MARKER}\n`));
    assert.match(md, /\.\.\. and \d+ more (?:blocking |advisory )?findings/);
    assert.equal(md, renderMarkdownSummary(bigScan));

    // Strict smaller custom budget also preserves marker and truncation summary
    const tightMd = renderMarkdownSummary(bigScan, { maxChars: 2048 });
    assert.ok(tightMd.length <= 2048, `expected <= 2048, got ${tightMd.length}`);
    assert.ok(tightMd.startsWith(`${STICKY_COMMENT_MARKER}\n`));
    assert.match(tightMd, /\.\.\. and \d+ more/);
  });

  it('caps GitHub Checks API annotations at 50 per batch', () => {
    const findings = Array.from({ length: 127 }, (_, i) => ({
      ruleId: `rule:check-${i}`,
      file: `src/file-${i}.js`,
      line: i + 1,
      severity: 'error',
      blocking: true,
      message: `Issue number ${i}`,
    }));
    const gh = formatGitHubCheckAnnotations({ findings, notCheckedModules: [] });
    assert.equal(gh.total, 127);
    assert.equal(gh.truncated, true);
    assert.equal(gh.annotations.length, GITHUB_ANNOTATIONS_BATCH_LIMIT);
    assert.equal(gh.batches.length, 3);
    assert.equal(gh.batches[0].length, 50);
    assert.equal(gh.batches[1].length, 50);
    assert.equal(gh.batches[2].length, 27);
    assert.ok(gh.batches.every((b) => b.length <= 50));
  });

  it('normalizes native runner results[], skips suppressed/passed checks, and deduplicates GitLab fingerprints', () => {
    const runnerReport = {
      results: [
        {
          module: 'taint',
          checks: [
            { ruleId: 'taint:sql-query', file: 'src/db.js', line: 10, severity: 'error', passed: false, message: 'Raw SQL concat' },
            { ruleId: 'taint:sql-query', file: 'src/db.js', line: 10, severity: 'error', passed: false, message: 'Raw SQL concat' },
            { ruleId: 'taint:sql-query', file: 'src/db.js', line: 12, severity: 'error', passed: false, suppressed: true, message: 'Suppressed' },
            { ruleId: 'taint:ok', file: 'src/db.js', line: 15, severity: 'error', passed: true, message: 'Passed' },
          ],
        },
      ],
      summary: { skippedNotChecked: [{ module: 'ast-php', reason: 'no php binary' }] },
    };
    const gl = formatGitLabCodeQuality(runnerReport);
    assert.equal(gl.length, 3); // 2 active findings + 1 gatetest:not-checked
    assert.equal(new Set(gl.map((e) => e.fingerprint)).size, 3);
    const md = renderMarkdownSummary(runnerReport);
    assert.match(md, /## GateTest Sovereign Gate: `BLOCKED`/);
    assert.match(md, /### NOT CHECKED — Verification Gaps/);
    assert.equal(md.includes('Suppressed'), false);
  });
});
