'use strict';

const path = require('node:path');
const { describe, expect, test } = require('bun:test');
const {
  VALID_STATUSES,
  REQUIRED_UNBUILT_IDS,
  unnegatedCertClaims,
  summarizeQuestionnaire,
  validateSecurityQuestionnaire,
} = require('../security-questionnaire.js');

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
        id: 'api-key-auth',
        category: 'auth',
        status: 'available',
        question: 'Are API requests authenticated?',
        answer: 'Yes, API routes require bearer tokens.',
        codeEvidence: ['src/auth/verify.js'],
      },
      {
        id: 'audit-logging',
        category: 'auth',
        status: 'partial',
        question: 'Are security events logged?',
        answer: 'Core authentication events are logged; admin export is planned.',
        codeEvidence: ['src/audit/logger.js'],
      },
      {
        id: 'soc2-type-2',
        category: 'compliance',
        status: 'not_available',
        question: 'Do you hold a SOC 2 Type II report?',
        answer: 'We do not currently hold a SOC 2 Type II report.',
        codeEvidence: [],
      },
    ],
    ...overrides,
  };
}

describe('security-questionnaire constants', () => {
  test('exposes frozen VALID_STATUSES and REQUIRED_UNBUILT_IDS', () => {
    expect(Object.isFrozen(VALID_STATUSES)).toBe(true);
    expect(VALID_STATUSES).toEqual(['available', 'partial', 'not_available']);

    expect(Object.isFrozen(REQUIRED_UNBUILT_IDS)).toBe(true);
    expect(REQUIRED_UNBUILT_IDS).toEqual([
      'soc2-type-2',
      'iso-27001',
      'saml-sso',
      'customer-managed-kms',
      'hipaa-baa',
    ]);
  });
});

describe('unnegatedCertClaims', () => {
  test('returns empty array for non-string or benign inputs', () => {
    expect(unnegatedCertClaims(null)).toEqual([]);
    expect(unnegatedCertClaims(undefined)).toEqual([]);
    expect(unnegatedCertClaims(42)).toEqual([]);
    expect(unnegatedCertClaims('All traffic is encrypted with TLS 1.3.')).toEqual([]);
  });

  test('flags unnegated SOC 2 and penetration-test claims', () => {
    expect(unnegatedCertClaims('We are SOC 2 Type II certified.')).toEqual([
      'We are SOC 2 Type II certified.',
    ]);
    expect(unnegatedCertClaims('SOC2 attestation is available on request.')).toEqual([
      'SOC2 attestation is available on request.',
    ]);
    expect(unnegatedCertClaims('Annual penetration testing is completed by a third party.')).toEqual([
      'Annual penetration testing is completed by a third party.',
    ]);
    expect(unnegatedCertClaims('External pen-tests run quarterly.')).toEqual([
      'External pen-tests run quarterly.',
    ]);
    expect(unnegatedCertClaims('We passed a pen test last month.')).toEqual([
      'We passed a pen test last month.',
    ]);
  });

  test('allows properly negated SOC 2 and penetration-test statements', () => {
    expect(unnegatedCertClaims('We do not hold a SOC 2 report.')).toEqual([]);
    expect(unnegatedCertClaims('No penetration testing has been performed yet.')).toEqual([]);
    expect(unnegatedCertClaims('We have never completed a SOC2 audit.')).toEqual([]);
    expect(unnegatedCertClaims('Neither SOC 2 nor ISO 27001 is claimed.')).toEqual([]);
    expect(unnegatedCertClaims('Operates without third-party pen-testing.')).toEqual([]);
  });

  test('evaluates each sentence and line independently so earlier negation does not mask a claim', () => {
    const multiSentence = 'We do not have ISO 27001. We are SOC 2 certified.';
    expect(unnegatedCertClaims(multiSentence)).toEqual(['We are SOC 2 certified.']);

    const multiLine = 'No SOC 2 report today.\nWe run annual penetration tests.';
    expect(unnegatedCertClaims(multiLine)).toEqual(['We run annual penetration tests.']);
  });
});

describe('summarizeQuestionnaire', () => {
  test('counts rows by valid status and ignores invalid entries', () => {
    const counts = summarizeQuestionnaire({
      rows: [
        { status: 'available' },
        { status: 'available' },
        { status: 'partial' },
        { status: 'not_available' },
        { status: 'planned' },
        null,
        {},
      ],
    });
    expect(counts).toEqual({
      available: 2,
      partial: 1,
      not_available: 1,
      total: 4,
    });
  });

  test('returns zero counts for missing or empty data', () => {
    const empty = { available: 0, partial: 0, not_available: 0, total: 0 };
    expect(summarizeQuestionnaire(null)).toEqual(empty);
    expect(summarizeQuestionnaire(undefined)).toEqual(empty);
    expect(summarizeQuestionnaire({})).toEqual(empty);
    expect(summarizeQuestionnaire({ rows: [] })).toEqual(empty);
  });
});

describe('validateSecurityQuestionnaire', () => {
  const existingFiles = new Set([
    path.join('/repo', 'src/auth/verify.js'),
    path.join('/repo', 'src/audit/logger.js'),
  ]);
  const fakeExists = (p) => existingFiles.has(p);

  test('accepts a valid questionnaire and returns status counts', () => {
    const result = validateSecurityQuestionnaire(makeValidQuestionnaire(), {
      repoRoot: '/repo',
      existsSync: fakeExists,
    });

    expect(result).toEqual({
      valid: true,
      errors: [],
      counts: { available: 1, partial: 1, not_available: 1, total: 3 },
    });
  });

  test('rejects non-object inputs immediately', () => {
    for (const bad of [null, undefined, 'string', 123]) {
      expect(validateSecurityQuestionnaire(bad)).toEqual({
        valid: false,
        errors: ['questionnaire must be an object'],
        counts: { available: 0, partial: 0, not_available: 0, total: 0 },
      });
    }
  });

  test('validates top-level metadata fields', () => {
    const result = validateSecurityQuestionnaire(
      {
        schemaVersion: 0,
        lastVerified: '2026/05/01',
        categories: [],
        rows: [],
      },
      { repoRoot: '/repo', existsSync: fakeExists }
    );

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'schemaVersion must be a positive number',
      'lastVerified must be an ISO YYYY-MM-DD date',
      'categories must be a non-empty array',
      'rows must be a non-empty array',
    ]);
  });

  test('detects missing category id, duplicate category id, and missing title', () => {
    const data = makeValidQuestionnaire({
      categories: [
        { id: 'auth', title: 'Authentication' },
        { id: 'auth', title: 'Duplicate Auth' },
        { id: 'compliance', title: '   ' },
        { id: '', title: 'Blank ID' },
        null,
      ],
    });

    const result = validateSecurityQuestionnaire(data, {
      repoRoot: '/repo',
      existsSync: fakeExists,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'duplicate category id: auth',
      'category compliance missing title',
      'category missing id',
      'category missing id',
    ]);
  });

  test('detects missing/duplicate row ids, unknown categories, invalid statuses, and missing question/answer', () => {
    const data = makeValidQuestionnaire({
      rows: [
        null,
        { id: '  ', category: 'auth', status: 'available', question: 'Q', answer: 'A', codeEvidence: ['src/auth/verify.js'] },
        {
          id: 'r1',
          category: 'unknown-cat',
          status: 'planned',
          question: '   ',
          answer: '',
          codeEvidence: 'not-an-array',
        },
        {
          id: 'r1',
          category: 'auth',
          status: 'not_available',
          question: 'Valid question?',
          answer: 'Not implemented.',
          codeEvidence: [],
        },
      ],
    });

    const result = validateSecurityQuestionnaire(data, {
      repoRoot: '/repo',
      existsSync: fakeExists,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'row missing id',
      'row missing id',
      'row r1: unknown category "unknown-cat"',
      'row r1: invalid status "planned"',
      'row r1: missing question',
      'row r1: missing answer',
      'row r1: codeEvidence must be an array',
      'duplicate row id: r1',
    ]);
  });

  test('requires non-empty codeEvidence for available and partial rows, but allows empty for not_available', () => {
    const data = makeValidQuestionnaire({
      rows: [
        {
          id: 'avail-empty',
          category: 'auth',
          status: 'available',
          question: 'Q1',
          answer: 'A1',
          codeEvidence: [],
        },
        {
          id: 'partial-empty',
          category: 'auth',
          status: 'partial',
          question: 'Q2',
          answer: 'A2',
          codeEvidence: [],
        },
        {
          id: 'unbuilt-empty',
          category: 'compliance',
          status: 'not_available',
          question: 'Q3',
          answer: 'Not available.',
          codeEvidence: [],
        },
      ],
    });

    const result = validateSecurityQuestionnaire(data, {
      repoRoot: '/repo',
      existsSync: fakeExists,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'row avail-empty: status "available" requires at least 1 codeEvidence path',
      'row partial-empty: status "partial" requires at least 1 codeEvidence path',
    ]);
  });

  test('rejects unsafe codeEvidence paths without invoking existsSync and reports missing files', () => {
    const checkedPaths = [];
    const data = makeValidQuestionnaire({
      rows: [
        {
          id: 'path-checks',
          category: 'auth',
          status: 'available',
          question: 'Q',
          answer: 'A',
          codeEvidence: [
            '../escape.js',
            'src/../escape.js',
            './relative.js',
            '/etc/passwd',
            'src\\windows.js',
            'src//double.js',
            'src/',
            '   ',
            123,
            'src/missing.js',
            'src/auth/verify.js',
          ],
        },
      ],
    });

    const result = validateSecurityQuestionnaire(data, {
      repoRoot: '/repo',
      existsSync: (p) => {
        checkedPaths.push(p);
        return existingFiles.has(p);
      },
    });

    expect(checkedPaths).toEqual([
      path.join('/repo', 'src/missing.js'),
      path.join('/repo', 'src/auth/verify.js'),
    ]);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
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
  });

  test('flags unnegated SOC 2 or penetration-test claims in row answers', () => {
    const data = makeValidQuestionnaire({
      rows: [
        {
          id: 'honest-soc2',
          category: 'compliance',
          status: 'not_available',
          question: 'SOC 2?',
          answer: 'We do not have SOC 2 certification.',
          codeEvidence: [],
        },
        {
          id: 'dishonest-soc2',
          category: 'compliance',
          status: 'available',
          question: 'SOC 2?',
          answer: 'We are SOC 2 Type II certified.',
          codeEvidence: ['src/auth/verify.js'],
        },
        {
          id: 'dishonest-pentest',
          category: 'compliance',
          status: 'partial',
          question: 'Pen testing?',
          answer: 'External penetration testing is performed annually.',
          codeEvidence: ['src/audit/logger.js'],
        },
      ],
    });

    const result = validateSecurityQuestionnaire(data, {
      repoRoot: '/repo',
      existsSync: fakeExists,
    });

    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'row dishonest-soc2: unnegated SOC 2 or penetration-test claim in answer',
      'row dishonest-pentest: unnegated SOC 2 or penetration-test claim in answer',
    ]);
  });

  test('uses default repoRoot and fs.existsSync when opts are omitted', () => {
    const data = makeValidQuestionnaire({
      rows: [
        {
          id: 'self-evidence',
          category: 'auth',
          status: 'available',
          question: 'Does the validator exist?',
          answer: 'Yes, it lives in website/app/lib.',
          codeEvidence: ['website/app/lib/security-questionnaire.js'],
        },
        {
          id: 'missing-evidence',
          category: 'auth',
          status: 'partial',
          question: 'Does a nonexistent file exist?',
          answer: 'Partially verified.',
          codeEvidence: ['website/app/lib/__nonexistent_evidence_file__.js'],
        },
      ],
    });

    const result = validateSecurityQuestionnaire(data);
    expect(result.valid).toBe(false);
    expect(result.errors).toEqual([
      'row missing-evidence: codeEvidence path does not exist on disk: website/app/lib/__nonexistent_evidence_file__.js',
    ]);
  });
});
