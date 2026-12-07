'use strict';
/**
 * Control-pair tests for GT-F.159 (ADR-014 §4 rule 6):
 * headless skills eval results verifier and README check-state truth audit.
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const {
  STATUS,
  isValidIsoDate,
  parseEvalResults,
  evaluateSkillResult,
  parseReadmeCheckStates,
  verifyReadmeCheckStates,
  auditSkillsEvalState,
} = require('../src/core/skills-eval-harness');

const REPO_ROOT = path.join(__dirname, '..');

function plantRepo(files) {
  const root = makeTempDir('gt-f159-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, typeof body === 'string' ? body : JSON.stringify(body, null, 2));
  }
  return root;
}

function baseSkillFiles(name = 'demo-skill', readmeState = 'not checked') {
  return {
    [`.claude/skills/${name}/SKILL.md`]: `---\nname: ${name}\ndescription: Demo.\n---\nBody.\n`,
    [`.claude/skills/${name}/evals/positive.md`]: '# positive\n',
    [`.claude/skills/${name}/evals/negative.md`]: '# negative\n',
    '.claude/skills/README.md': [
      '| # | Skill | Fires on | Stage | Check state |',
      '|---|---|---|---|---|',
      `| 1 | \`${name}\` | demo | GT-F.155 | ${readmeState} |`,
      '| 2 | `future-skill` | later | GT-F.158 | not built |',
      '',
    ].join('\n'),
  };
}

test('negative control: valid evals/RESULTS.json and matching README check states return PASSED', () => {
  const root = plantRepo({
    ...baseSkillFiles('demo-skill', 'checked'),
    'evals/RESULTS.json': {
      date: '2026-12-04T13:00:00Z',
      model: 'claude-sonnet-4-6',
      commit: '598449890',
      runId: 'headless-eval-001',
      skills: {
        'demo-skill': { positive: 'PASSED', negative: 'PASSED' },
      },
    },
  });
  const report = auditSkillsEvalState(root);
  assert.strictEqual(report.status, STATUS.PASSED);
  assert.strictEqual(report.resultsPresent, true);
  assert.deepStrictEqual(report.findings, []);
  assert.strictEqual(report.summary.passed, 1);
  assert.strictEqual(report.summary.readmeCheckedClaims, 1);
  assert.strictEqual(report.summary.readmeVerifiedClaims, 1);
  assert.strictEqual(report.summary.readmeUnverifiedClaims, 0);
  assert.strictEqual(report.skills[0].score, 1);
});

test('negative control: per-skill evals/RESULTS.json with verdicts object also passes', () => {
  const root = plantRepo({
    ...baseSkillFiles('alpha', 'PASSED'),
    '.claude/skills/alpha/evals/RESULTS.json': {
      date: '2026-12-04',
      model: 'gemini-4-neon',
      runId: 'run-alpha-1',
      verdicts: { positive: { verdict: 'PASSED' }, negative: { verdict: 'PASSED' } },
    },
  });
  const report = auditSkillsEvalState(root);
  assert.strictEqual(report.status, STATUS.PASSED);
  assert.deepStrictEqual(report.findings, []);
  assert.deepStrictEqual(report.resultsSources, ['.claude/skills/alpha/evals/RESULTS.json']);
});

test('positive control: README claiming PASSED/checked without recorded run is BLOCKED (unverified-readme-claim)', () => {
  const root = plantRepo(baseSkillFiles('demo-skill', 'checked'));
  const report = auditSkillsEvalState(root);
  assert.strictEqual(report.status, STATUS.BLOCKED);
  assert.strictEqual(report.resultsPresent, false);
  assert.strictEqual(report.summary.readmeUnverifiedClaims, 1);
  assert.ok(report.findings.some((f) => f.code === 'unverified-readme-claim' && f.skill === 'demo-skill'));
});

test('positive control: missing negative or missing positive eval verdict is BLOCKED (incomplete-eval-pair)', () => {
  const missingNeg = plantRepo({
    ...baseSkillFiles('demo-skill', 'not checked'),
    'evals/RESULTS.json': {
      date: '2026-12-04',
      model: 'claude-sonnet-4-6',
      commit: '598449890',
      skills: { 'demo-skill': { positive: 'PASSED' } },
    },
  });
  const negReport = auditSkillsEvalState(missingNeg);
  assert.strictEqual(negReport.status, STATUS.BLOCKED);
  assert.ok(negReport.findings.some((f) => f.code === 'incomplete-eval-pair' && f.skill === 'demo-skill'));

  const missingPos = evaluateSkillResult('demo-skill', {
    date: '2026-12-04',
    model: 'claude-sonnet-4-6',
    runId: 'run-2',
    negative: 'PASSED',
  });
  assert.strictEqual(missingPos.status, STATUS.BLOCKED);
  assert.strictEqual(missingPos.code, 'incomplete-eval-pair');
  assert.strictEqual(missingPos.score, 0);
});

test('three-state honesty: missing RESULTS.json with honest not checked README returns NOT CHECKED', () => {
  const root = plantRepo(baseSkillFiles('demo-skill', 'not checked'));
  const report = auditSkillsEvalState(root);
  assert.strictEqual(report.status, STATUS.NOT_CHECKED);
  assert.strictEqual(report.resultsPresent, false);
  assert.deepStrictEqual(report.findings, []);
  assert.strictEqual(report.summary.notChecked, 1);
  assert.strictEqual(report.summary.passed, 0);
  assert.strictEqual(report.skills[0].code, 'no-recorded-run');
});

test('positive control: invalid date, empty model, missing provenance, or malformed JSON are BLOCKED', () => {
  assert.strictEqual(isValidIsoDate('2026-02-30'), false);
  assert.strictEqual(isValidIsoDate('2026-12-04T25:00:00Z'), false);
  assert.strictEqual(isValidIsoDate('2026-12-04T13:07:31Z'), true);

  const badMeta = parseEvalResults({
    date: '2026-02-30',
    model: ' ',
    commit: 'not-a-hex-sha',
    skills: { 'demo-skill': { positive: 'PASSED', negative: 'PASSED' } },
  });
  assert.strictEqual(badMeta.ok, false);
  assert.strictEqual(badMeta.code, 'invalid-eval-metadata');
  assert.ok(badMeta.reasons.length >= 3);

  const malformedRoot = plantRepo({
    ...baseSkillFiles('demo-skill', 'not checked'),
    'evals/RESULTS.json': '{not-valid-json',
  });
  const badJsonReport = auditSkillsEvalState(malformedRoot);
  assert.strictEqual(badJsonReport.status, STATUS.BLOCKED);
  assert.ok(badJsonReport.findings.some((f) => f.code === 'invalid-results-json'));

  const badVerdict = evaluateSkillResult('demo-skill', {
    date: '2026-12-04',
    model: 'claude-sonnet-4-6',
    commit: '598449890',
    positive: 'PASSED',
    negative: 'skipped',
  });
  assert.strictEqual(badVerdict.status, STATUS.BLOCKED);
  assert.strictEqual(badVerdict.code, 'invalid-verdict');
});

test('positive control: missing eval markdown definition and stale/missing README rows are BLOCKED', () => {
  const missingEvalDef = evaluateSkillResult(
    'demo-skill',
    { date: '2026-12-04', model: 'claude-sonnet-4-6', commit: '598449890', positive: 'PASSED', negative: 'PASSED' },
    { hasPositiveFile: true, hasNegativeFile: false },
  );
  assert.strictEqual(missingEvalDef.status, STATUS.BLOCKED);
  assert.strictEqual(missingEvalDef.code, 'missing-eval-definition');

  const rows = parseReadmeCheckStates('| Skill | Check state |\n|---|---|\n| `demo-skill` | not built |\n');
  const check = verifyReadmeCheckStates(rows, {
    'demo-skill': { status: STATUS.NOT_CHECKED },
    'unlisted-skill': { status: STATUS.NOT_CHECKED },
  });
  assert.strictEqual(check.status, STATUS.BLOCKED);
  assert.ok(check.findings.some((f) => f.code === 'stale-readme-state' && f.skill === 'demo-skill'));
  assert.ok(check.findings.some((f) => f.code === 'missing-readme-entry' && f.skill === 'unlisted-skill'));
});

test('real-repo read-only audit of current GateTest checkout enforces honest three-state reporting', () => {
  const report = auditSkillsEvalState(REPO_ROOT);
  assert.strictEqual(report.skillsDirExists, true);
  assert.ok(report.summary.totalSkills >= 9, `expected >= 9 built skills, got ${report.summary.totalSkills}`);
  assert.ok(report.readme.length >= 12, `expected >= 12 README rows, got ${report.readme.length}`);
  assert.strictEqual(report.summary.readmeUnverifiedClaims, 0);
  assert.deepStrictEqual(report.findings, []);
  assert.strictEqual(report.status, report.summary.notChecked === 0 && report.summary.passed === report.summary.totalSkills ? STATUS.PASSED : STATUS.NOT_CHECKED);
  assert.strictEqual(report.summary.passed + report.summary.blocked + report.summary.notChecked, report.summary.totalSkills);
});
