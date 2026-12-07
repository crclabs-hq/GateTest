'use strict';

/**
 * GT-F.57: Security questionnaire page truth-verification and control-pair tests.
 * Verifies every available/partial questionnaire row cites real code on disk,
 * unbuilt enterprise controls are honestly marked not_available, and synthetic
 * dishonest rows are rejected by the shared validator.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  VALID_STATUSES, REQUIRED_UNBUILT_IDS, unnegatedCertClaims,
  summarizeQuestionnaire, validateSecurityQuestionnaire,
} = require('../website/app/lib/security-questionnaire');

const REPO_ROOT = path.resolve(__dirname, '..');
const DATA_PATH = path.join(REPO_ROOT, 'website', 'app', 'data', 'security-questionnaire.json');
const PAGE_PATH = path.join(REPO_ROOT, 'website', 'app', 'security', 'page.tsx');
const TABLE_PATH = path.join(REPO_ROOT, 'website', 'app', 'security', 'QuestionnaireTable.tsx');

const DATA = JSON.parse(fs.readFileSync(DATA_PATH, 'utf8'));

describe('GT-F.57 security questionnaire data truth checks', () => {
  it('passes shared validator with every available/partial codeEvidence file existing on disk', () => {
    const result = validateSecurityQuestionnaire(DATA, { repoRoot: REPO_ROOT });
    assert.deepEqual(result.errors, [], `Unexpected validation errors: ${result.errors.join('; ')}`);
    assert.equal(result.valid, true);
    assert.ok(result.counts.available >= 10, `expected >= 10 available rows, got ${result.counts.available}`);
    assert.ok(result.counts.partial >= 2, `expected >= 2 partial rows, got ${result.counts.partial}`);
    assert.ok(result.counts.not_available >= 5, `expected >= 5 not_available rows, got ${result.counts.not_available}`);

    for (const row of DATA.rows) {
      if (row.status === 'available' || row.status === 'partial') {
        assert.ok(row.codeEvidence.length >= 1, `row ${row.id} lacks codeEvidence`);
        for (const rel of row.codeEvidence) {
          assert.equal(fs.existsSync(path.join(REPO_ROOT, rel)), true, `row ${row.id} cites missing file: ${rel}`);
        }
      }
    }
  });

  it('honestly marks unbuilt enterprise controls as not_available', () => {
    const byId = new Map(DATA.rows.map((r) => [r.id, r]));
    for (const id of REQUIRED_UNBUILT_IDS) {
      const row = byId.get(id);
      assert.ok(row, `missing required unbuilt row: ${id}`);
      assert.equal(row.status, 'not_available', `row ${id} must be not_available, got ${row.status}`);
      assert.match(row.answer, /\bnot available\b/i, `row ${id} answer must state not available`);
    }
  });

  it('contains zero vendor-branded fluff, unverified accuracy claims, or hardcoded emails', () => {
    const raw = fs.readFileSync(DATA_PATH, 'utf8');
    const retiredHost = ['glue', 'cron'].join('');
    const forbidden = [
      /\b100%\s*(accurate|accuracy|secure|guarantee|precision)\b/i,
      /\b0\.0%\s*(false\s+positives?|noise)\b/i,
      /\bmilitary[- ]grade\b/i,
      /\bbank[- ]grade\b/i,
      /\bbounty\b|\breward\b/i,
      /[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[a-z]{2,}/,
      new RegExp(`\\b(crontech|hetzner|${retiredHost})\\b`, 'i'),
    ];
    for (const pattern of forbidden) {
      assert.doesNotMatch(raw, pattern, `questionnaire JSON matched forbidden pattern ${pattern}`);
    }
  });

  it('/security page wires questionnaire data, table component, and keeps <= 300 lines', () => {
    const pageSrc = fs.readFileSync(PAGE_PATH, 'utf8');
    const tableSrc = fs.readFileSync(TABLE_PATH, 'utf8');
    assert.ok(pageSrc.split('\n').length <= 300, 'website/app/security/page.tsx exceeds 300 lines');
    assert.match(pageSrc, /security-questionnaire\.json/);
    assert.match(pageSrc, /QuestionnaireTable/);
    assert.match(pageSrc, /path:\s*"\/security"/);
    assert.match(tableSrc, /Filter questionnaire by status/);
    assert.match(tableSrc, /Download JSON/);
  });
});

describe('GT-F.57 control pairs — validator rejects dishonest or broken rows', () => {
  const makeSynthetic = (rowOverride) => ({
    schemaVersion: 1,
    lastVerified: '2026-12-07',
    policy: 'Test policy',
    categories: [{ id: 'cat-1', title: 'Category 1', description: 'Category description' }],
    rows: [
      {
        id: 'synthetic-row',
        category: 'cat-1',
        question: 'Does this control exist?',
        status: 'available',
        answer: 'Yes, enforced in code.',
        codeEvidence: ['src/core/hosted-mode.js'],
        ...rowOverride,
      },
    ],
  });

  it('accepts a valid synthetic row backed by an existing repo file', () => {
    const res = validateSecurityQuestionnaire(makeSynthetic({}), { repoRoot: REPO_ROOT });
    assert.equal(res.valid, true);
    assert.deepEqual(res.errors, []);
    assert.deepEqual(summarizeQuestionnaire(makeSynthetic({})), { available: 1, partial: 0, not_available: 0, total: 1 });
  });

  it('rejects a synthetic row citing a nonexistent codeEvidence path', () => {
    const bad = makeSynthetic({ codeEvidence: ['src/core/does-not-exist-gt-f57.js'] });
    const res = validateSecurityQuestionnaire(bad, { repoRoot: REPO_ROOT });
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => /does not exist on disk/.test(e)));
  });

  it('rejects an available or partial row with empty codeEvidence', () => {
    for (const status of ['available', 'partial']) {
      const bad = makeSynthetic({ status, codeEvidence: [] });
      const res = validateSecurityQuestionnaire(bad, { repoRoot: REPO_ROOT });
      assert.equal(res.valid, false, `status ${status} with empty codeEvidence must fail`);
      assert.ok(res.errors.some((e) => /requires at least 1 codeEvidence path/.test(e)));
    }
  });

  it('rejects path traversal and enforces control pairs for SOC 2, ISO 27001, HIPAA BAA, and pen-test claims', () => {
    const traversal = makeSynthetic({ codeEvidence: ['../etc/passwd'] });
    const traversalRes = validateSecurityQuestionnaire(traversal, { repoRoot: REPO_ROOT });
    assert.equal(traversalRes.valid, false);
    assert.ok(traversalRes.errors.some((e) => /invalid codeEvidence path/.test(e)));

    for (const answer of [
      'We hold a SOC 2 Type II report.',
      'We are ISO 27001 certified.',
      'GateTest maintains ISO/IEC 27001 certification.',
      'We execute a HIPAA BAA on request.',
    ]) {
      const res = validateSecurityQuestionnaire(
        makeSynthetic({ status: 'not_available', answer, codeEvidence: [] }),
        { repoRoot: REPO_ROOT },
      );
      assert.equal(res.valid, false, `unnegated claim must fail: ${answer}`);
      assert.ok(res.errors.some((e) => /unnegated certification\/attestation claim/.test(e)));
    }

    for (const answer of [
      'Not available. GateTest does not hold an ISO/IEC 27001 certification today.',
      'Not available. GateTest does not offer a HIPAA BAA today.',
    ]) {
      const res = validateSecurityQuestionnaire(
        makeSynthetic({ status: 'not_available', answer, codeEvidence: [] }),
        { repoRoot: REPO_ROOT },
      );
      assert.equal(res.valid, true, `negated not_available row must pass: ${answer}`);
    }
  });
});

describe('GT-F.57 security-questionnaire library unit coverage', () => {
  const existingFiles = new Set([
    path.join('/repo', 'src/auth/verify.js'),
    path.join('/repo', 'src/audit/logger.js'),
  ]);
  const fakeExists = (p) => existingFiles.has(p);

  function makeValidQuestionnaire(overrides = {}) {
    return {
      schemaVersion: 1,
      lastVerified: '2026-05-01',
      categories: [
        { id: 'auth', title: 'Authentication & Access' },
        { id: 'compliance', title: 'Compliance & Audits' },
      ],
      rows: [
        {
          id: 'api-key-auth', category: 'auth', status: 'available',
          question: 'Are API requests authenticated?', answer: 'Yes, API routes require bearer tokens.',
          codeEvidence: ['src/auth/verify.js'],
        },
        {
          id: 'audit-logging', category: 'auth', status: 'partial',
          question: 'Are security events logged?', answer: 'Core authentication events are logged; admin export is planned.',
          codeEvidence: ['src/audit/logger.js'],
        },
        {
          id: 'soc2-type-2', category: 'compliance', status: 'not_available',
          question: 'Do you hold a SOC 2 Type II report?', answer: 'We do not currently hold a SOC 2 Type II report.',
          codeEvidence: [],
        },
      ],
      ...overrides,
    };
  }

  it('exposes frozen VALID_STATUSES and REQUIRED_UNBUILT_IDS', () => {
    assert.equal(Object.isFrozen(VALID_STATUSES), true);
    assert.deepEqual(VALID_STATUSES, ['available', 'partial', 'not_available']);
    assert.equal(Object.isFrozen(REQUIRED_UNBUILT_IDS), true);
    assert.deepEqual(REQUIRED_UNBUILT_IDS, ['soc2-type-2', 'iso-27001', 'saml-sso', 'customer-managed-kms', 'hipaa-baa']);
  });

  it('unnegatedCertClaims handles non-strings, benign text, unnegated claims, negations, and multi-sentence isolation', () => {
    for (const v of [null, undefined, 42, 'All traffic is encrypted with TLS 1.3.']) {
      assert.deepEqual(unnegatedCertClaims(v), []);
    }
    for (const claim of [
      'We are SOC 2 Type II certified.', 'SOC2 attestation is available on request.',
      'Annual penetration testing is completed by a third party.', 'External pen-tests run quarterly.',
      'We passed a pen test last month.', 'We hold ISO 27001 certification.',
      'Our ISO/IEC 27001 audit is current.', 'Enterprise plans include a HIPAA BAA.',
    ]) assert.deepEqual(unnegatedCertClaims(claim), [claim]);
    for (const negated of [
      'We do not hold a SOC 2 report.', 'No penetration testing has been performed yet.',
      'We have never completed a SOC2 audit.', 'Neither SOC 2 nor ISO 27001 is claimed.',
      'Operates without third-party pen-testing.', 'We do not hold an ISO/IEC 27001 certification.',
      'No HIPAA BAA is available today.',
    ]) assert.deepEqual(unnegatedCertClaims(negated), []);
    assert.deepEqual(
      unnegatedCertClaims('We do not have ISO 27001. We are SOC 2 certified.'),
      ['We are SOC 2 certified.'],
    );
    assert.deepEqual(
      unnegatedCertClaims('No SOC 2 report today.\nWe run annual penetration tests.'),
      ['We run annual penetration tests.'],
    );
  });

  it('summarizeQuestionnaire counts valid statuses, ignores invalid entries, and handles empty input', () => {
    assert.deepEqual(
      summarizeQuestionnaire({
        rows: [
          { status: 'available' }, { status: 'available' }, { status: 'partial' },
          { status: 'not_available' }, { status: 'planned' }, null, {},
        ],
      }),
      { available: 2, partial: 1, not_available: 1, total: 4 },
    );
    const empty = { available: 0, partial: 0, not_available: 0, total: 0 };
    for (const input of [null, undefined, {}, { rows: [] }]) {
      assert.deepEqual(summarizeQuestionnaire(input), empty);
    }
  });

  it('validateSecurityQuestionnaire accepts valid data and rejects non-objects or bad metadata', () => {
    assert.deepEqual(
      validateSecurityQuestionnaire(makeValidQuestionnaire(), { repoRoot: '/repo', existsSync: fakeExists }),
      { valid: true, errors: [], counts: { available: 1, partial: 1, not_available: 1, total: 3 } },
    );
    for (const bad of [null, undefined, 'string', 123]) {
      assert.deepEqual(validateSecurityQuestionnaire(bad), {
        valid: false,
        errors: ['questionnaire must be an object'],
        counts: { available: 0, partial: 0, not_available: 0, total: 0 },
      });
    }
    const badMeta = validateSecurityQuestionnaire(
      { schemaVersion: 0, lastVerified: '2026/05/01', categories: [], rows: [] },
      { repoRoot: '/repo', existsSync: fakeExists },
    );
    assert.equal(badMeta.valid, false);
    assert.deepEqual(badMeta.errors, [
      'schemaVersion must be a positive number',
      'lastVerified must be an ISO YYYY-MM-DD date',
      'categories must be a non-empty array',
      'rows must be a non-empty array',
    ]);
  });

  it('validateSecurityQuestionnaire detects malformed categories, duplicate/invalid rows, and missing codeEvidence', () => {
    const catRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        categories: [
          { id: 'auth', title: 'Authentication' },
          { id: 'auth', title: 'Duplicate Auth' },
          { id: 'compliance', title: '   ' },
          { id: '', title: 'Blank ID' },
          null,
        ],
      }),
      { repoRoot: '/repo', existsSync: fakeExists },
    );
    assert.equal(catRes.valid, false);
    assert.deepEqual(catRes.errors, [
      'duplicate category id: auth',
      'category compliance missing title',
      'category missing id',
      'category missing id',
    ]);

    const rowRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        rows: [
          null,
          { id: '  ', category: 'auth', status: 'available', question: 'Q', answer: 'A', codeEvidence: ['src/auth/verify.js'] },
          { id: 'r1', category: 'unknown-cat', status: 'planned', question: '   ', answer: '', codeEvidence: 'not-an-array' },
          { id: 'r1', category: 'auth', status: 'not_available', question: 'Valid question?', answer: 'Not implemented.', codeEvidence: [] },
        ],
      }),
      { repoRoot: '/repo', existsSync: fakeExists },
    );
    assert.equal(rowRes.valid, false);
    assert.deepEqual(rowRes.errors, [
      'row missing id',
      'row missing id',
      'row r1: unknown category "unknown-cat"',
      'row r1: invalid status "planned"',
      'row r1: missing question',
      'row r1: missing answer',
      'row r1: codeEvidence must be an array',
      'duplicate row id: r1',
    ]);

    const evRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        rows: [
          { id: 'avail-empty', category: 'auth', status: 'available', question: 'Q1', answer: 'A1', codeEvidence: [] },
          { id: 'partial-empty', category: 'auth', status: 'partial', question: 'Q2', answer: 'A2', codeEvidence: [] },
          { id: 'unbuilt-empty', category: 'compliance', status: 'not_available', question: 'Q3', answer: 'Not available.', codeEvidence: [] },
        ],
      }),
      { repoRoot: '/repo', existsSync: fakeExists },
    );
    assert.equal(evRes.valid, false);
    assert.deepEqual(evRes.errors, [
      'row avail-empty: status "available" requires at least 1 codeEvidence path',
      'row partial-empty: status "partial" requires at least 1 codeEvidence path',
    ]);
  });

  it('validateSecurityQuestionnaire rejects unsafe codeEvidence paths before existsSync, flags cert claims, and uses default fs', () => {
    const checkedPaths = [];
    const pathRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        rows: [{
          id: 'path-checks', category: 'auth', status: 'available', question: 'Q', answer: 'A',
          codeEvidence: [
            '../escape.js', 'src/../escape.js', './relative.js', '/etc/passwd',
            'src\\windows.js', 'src//double.js', 'src/', '   ', 123,
            'src/missing.js', 'src/auth/verify.js',
          ],
        }],
      }),
      { repoRoot: '/repo', existsSync: (p) => { checkedPaths.push(p); return existingFiles.has(p); } },
    );
    assert.deepEqual(checkedPaths, [path.join('/repo', 'src/missing.js'), path.join('/repo', 'src/auth/verify.js')]);
    assert.equal(pathRes.valid, false);
    assert.deepEqual(pathRes.errors, [
      'row path-checks: invalid codeEvidence path "../escape.js"',
      'row path-checks: invalid codeEvidence path "src/../escape.js"',
      'row path-checks: invalid codeEvidence path "./relative.js"',
      'row path-checks: invalid codeEvidence path "/etc/passwd"',
      'row path-checks: invalid codeEvidence path "src\\windows.js"',
      'row path-checks: invalid codeEvidence path "src//double.js"',
      'row path-checks: invalid codeEvidence path "src/"',
      'row path-checks: invalid codeEvidence path "   "',
      'row path-checks: invalid codeEvidence path "123"',
      'row path-checks: codeEvidence path does not exist on disk: src/missing.js',
    ]);

    const certRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        rows: [
          { id: 'honest-soc2', category: 'compliance', status: 'not_available', question: 'SOC 2?', answer: 'We do not have SOC 2 certification.', codeEvidence: [] },
          { id: 'honest-iso', category: 'compliance', status: 'not_available', question: 'ISO?', answer: 'Not available. We do not hold ISO/IEC 27001.', codeEvidence: [] },
          { id: 'honest-hipaa', category: 'compliance', status: 'not_available', question: 'HIPAA?', answer: 'Not available. We do not sign a HIPAA BAA.', codeEvidence: [] },
          { id: 'dishonest-soc2', category: 'compliance', status: 'available', question: 'SOC 2?', answer: 'We are SOC 2 Type II certified.', codeEvidence: ['src/auth/verify.js'] },
          { id: 'dishonest-pentest', category: 'compliance', status: 'partial', question: 'Pen testing?', answer: 'External penetration testing is performed annually.', codeEvidence: ['src/audit/logger.js'] },
          { id: 'dishonest-iso', category: 'compliance', status: 'available', question: 'ISO?', answer: 'We maintain ISO/IEC 27001 compliance.', codeEvidence: ['src/auth/verify.js'] },
          { id: 'dishonest-hipaa', category: 'compliance', status: 'available', question: 'HIPAA?', answer: 'Enterprise customers receive a HIPAA BAA.', codeEvidence: ['src/auth/verify.js'] },
        ],
      }),
      { repoRoot: '/repo', existsSync: fakeExists },
    );
    assert.equal(certRes.valid, false);
    const certMsg = 'unnegated certification/attestation claim (SOC 2, ISO 27001, HIPAA BAA, or penetration-test) in answer';
    assert.deepEqual(certRes.errors, [
      `row dishonest-soc2: ${certMsg}`, `row dishonest-pentest: ${certMsg}`,
      `row dishonest-iso: ${certMsg}`, `row dishonest-hipaa: ${certMsg}`,
    ]);

    const defaultFsRes = validateSecurityQuestionnaire(
      makeValidQuestionnaire({
        rows: [
          { id: 'self-evidence', category: 'auth', status: 'available', question: 'Does validator exist?', answer: 'Yes.', codeEvidence: ['website/app/lib/security-questionnaire.js'] },
          { id: 'missing-evidence', category: 'auth', status: 'partial', question: 'Missing?', answer: 'Partial.', codeEvidence: ['website/app/lib/__nonexistent_evidence_file__.js'] },
        ],
      }),
    );
    assert.equal(defaultFsRes.valid, false);
    assert.deepEqual(defaultFsRes.errors, [
      'row missing-evidence: codeEvidence path does not exist on disk: website/app/lib/__nonexistent_evidence_file__.js',
    ]);
  });
});
