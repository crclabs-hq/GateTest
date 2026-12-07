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
  REQUIRED_UNBUILT_IDS,
  summarizeQuestionnaire,
  validateSecurityQuestionnaire,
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
          assert.equal(
            fs.existsSync(path.join(REPO_ROOT, rel)),
            true,
            `row ${row.id} cites missing file: ${rel}`,
          );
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
    categories: [{ id: 'cat-1', title: 'Category 1', summary: 'Summary' }],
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
    assert.deepEqual(summarizeQuestionnaire(makeSynthetic({})), {
      available: 1,
      partial: 0,
      not_available: 0,
      total: 1,
    });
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

  it('rejects path traversal and unnegated SOC 2 / penetration-test claims', () => {
    const traversal = makeSynthetic({ codeEvidence: ['../etc/passwd'] });
    const traversalRes = validateSecurityQuestionnaire(traversal, { repoRoot: REPO_ROOT });
    assert.equal(traversalRes.valid, false);
    assert.ok(traversalRes.errors.some((e) => /invalid codeEvidence path/.test(e)));

    const badCert = makeSynthetic({
      status: 'not_available',
      answer: 'We hold a SOC 2 Type II report.',
      codeEvidence: [],
    });
    const certRes = validateSecurityQuestionnaire(badCert, { repoRoot: REPO_ROOT });
    assert.equal(certRes.valid, false);
    assert.ok(certRes.errors.some((e) => /unnegated SOC 2 or penetration-test claim/.test(e)));
  });
});
