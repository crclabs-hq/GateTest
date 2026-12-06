'use strict';

const { describe, it } = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const {
  STAGE3_SKILL_NAMES, STAGE3_SKILL_SPECS, parseSkillFrontmatter,
  validateStage3SkillDocument, auditStage3SkillsDirectory,
} = require('../src/core/skills-stage3-contract');

const REPO_SKILLS_ROOT = path.join(__dirname, '..', '.claude', 'skills');
const BOTH_EVALS = [
  { kind: 'positive', name: 'positive.md', content: '# positive case\nPrompt: fire.\n' },
  { kind: 'negative', name: 'negative.md', content: '# negative case\nPrompt: stay quiet.\n' },
];

const CLEAN_DOCS = {
  'red-main': [
    '---', 'name: red-main',
    'description: Main is red or a deploy stalled. Measure live commit first and classify infra vs code failures.',
    '---', '# red-main', '## Steps',
    '1. Measure first against /api/platform-status before acting.',
    '2. Classify the failure as infra vs code and re-run only infra.',
    '## Traps',
    '- Never push directly to main and never disable or soften the gate.',
    '- Never merge from this skill; the orchestrator merges.',
  ].join('\n'),
  'sync-surfaces': [
    '---', 'name: sync-surfaces',
    'description: Sync tier, capability list, module count, GitHub API, and webhook event changes across all four surfaces.',
    '---', '# sync-surfaces', '## Steps',
    '1. Update all four surfaces (engine, website, listing, App config) together.',
    '2. Never hand-write counts; import site-stats.json and github-app-permissions.js.',
    '3. Run tests/marketplace-sync.test.js and tests/module-count-sync.test.js.',
    '## Traps',
    '- Never rewrite dated evidence measurements.',
    '- Surface 4 cannot be edited here; report it as NOT CHECKED.',
  ].join('\n'),
  'adr-author': [
    '---', 'name: adr-author',
    'description: Write an ADR for a design, architecture, or major capability plan. Writing needs no authorization.',
    '---', '# adr-author', '## Steps',
    '1. Assign the next sequential ADR number after inspecting existing ADRs.',
    '2. Document Context, Decision, Consequences, rollback, and alternatives rejected.',
    '## Traps',
    '- Do not execute a stage in the proposal PR without authorization.',
  ].join('\n'),
};

function plantSkillsDir(files) {
  const root = makeTempDir('gt-f157-skills-');
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(root, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body, 'utf8');
  }
  return root;
}

describe('[GT-F.157] STAGE3_SKILL_SPECS contract integrity', () => {
  it('exposes deeply frozen specs for red-main, sync-surfaces, and adr-author', () => {
    assert.deepStrictEqual(STAGE3_SKILL_NAMES, ['red-main', 'sync-surfaces', 'adr-author']);
    assert.strictEqual(Object.isFrozen(STAGE3_SKILL_SPECS), true);
    for (const name of STAGE3_SKILL_NAMES) {
      const spec = STAGE3_SKILL_SPECS[name];
      assert.strictEqual(Object.isFrozen(spec), true);
      assert.strictEqual(Object.isFrozen(spec.requiredGuardrails), true);
      assert.strictEqual(Object.isFrozen(spec.requiredGuardrails[0]), true);
      assert.strictEqual(Object.isFrozen(spec.contradictoryPatterns), true);
      assert.deepStrictEqual(spec.requiredEvalKinds, ['positive', 'negative']);
    }
  });
});

describe('[GT-F.157] validateStage3SkillDocument control pairs', () => {
  it('POSITIVE CONTROL: clean synthetic documents with both evals pass for all 3 stage-3 skills', () => {
    for (const name of STAGE3_SKILL_NAMES) {
      const res = validateStage3SkillDocument(name, CLEAN_DOCS[name], BOTH_EVALS);
      assert.strictEqual(res.status, 'PASSED', `${name}: ${res.violations.join('; ')}`);
      assert.deepStrictEqual(res.violations, []);
      assert.deepStrictEqual(res.missingEvalKinds, []);
    }
    const objEvalRes = validateStage3SkillDocument('adr-author', CLEAN_DOCS['adr-author'], { positive: 'case', negative: 'case' });
    assert.strictEqual(objEvalRes.status, 'PASSED');
  });

  it('NEGATIVE CONTROL: rejects missing/mismatched frontmatter, long description, missing triggers, and >80 lines', () => {
    const noFm = validateStage3SkillDocument('red-main', '# red-main\nno frontmatter', BOTH_EVALS);
    assert.strictEqual(noFm.status, 'BLOCKED');
    assert.ok(noFm.violations.some((v) => v.includes('missing YAML frontmatter')));

    const bad = [
      '---', 'name: wrong-name', `description: ${'x'.repeat(305)}`, '---',
      ...Array.from({ length: 82 }, (_, i) => `line ${i}`),
    ].join('\n');
    const res = validateStage3SkillDocument('red-main', bad, BOTH_EVALS);
    assert.strictEqual(res.status, 'BLOCKED');
    assert.ok(res.violations.some((v) => v.includes('does not match "red-main"')));
    assert.ok(res.violations.some((v) => v.includes('exceeds 300 chars')));
    assert.ok(res.violations.some((v) => v.includes('lacks required trigger keywords')));
    assert.ok(res.violations.some((v) => v.includes('exceeds 80 lines')));
  });

  it('NEGATIVE CONTROL: catches missing guardrails, missing headings, and contradictory instructions', () => {
    const badRedMain = `${CLEAN_DOCS['red-main'].replace('Never push directly to main and ', '')}\nPush directly to main to fix fast.\n`;
    const r1 = validateStage3SkillDocument('red-main', badRedMain, BOTH_EVALS);
    assert.strictEqual(r1.status, 'BLOCKED');
    assert.ok(r1.violations.some((v) => v.includes('guardrail:never-push-main')));
    assert.ok(r1.violations.some((v) => v.includes('contradiction:push-to-main')));

    const badSync = `${CLEAN_DOCS['sync-surfaces'].replace('## Traps\n', '')}\nDefer listing to a later pass.\n`;
    const r2 = validateStage3SkillDocument('sync-surfaces', badSync, BOTH_EVALS);
    assert.strictEqual(r2.status, 'BLOCKED');
    assert.ok(r2.violations.some((v) => v.includes('missing required heading "## Traps"')));
    assert.ok(r2.violations.some((v) => v.includes('contradiction:defer-surface-sync')));

    const badAdr = `${CLEAN_DOCS['adr-author'].replace('Consequences, rollback, and alternatives rejected', 'notes')}\nExecute all stages immediately.\n`;
    const r3 = validateStage3SkillDocument('adr-author', badAdr, BOTH_EVALS);
    assert.strictEqual(r3.status, 'BLOCKED');
    assert.ok(r3.violations.some((v) => v.includes('guardrail:consequences-or-tradeoffs')));
    assert.ok(r3.violations.some((v) => v.includes('contradiction:execute-on-proposal')));
  });

  it('NEGATIVE CONTROL: enforces positive + negative non-empty eval coverage', () => {
    const missingNeg = validateStage3SkillDocument('red-main', CLEAN_DOCS['red-main'], ['positive.md']);
    assert.strictEqual(missingNeg.status, 'BLOCKED');
    assert.deepStrictEqual(missingNeg.missingEvalKinds, ['negative']);

    const emptyPos = validateStage3SkillDocument('sync-surfaces', CLEAN_DOCS['sync-surfaces'], [
      { kind: 'positive', content: '   \n' },
      { kind: 'negative', content: 'valid negative case' },
    ]);
    assert.strictEqual(emptyPos.status, 'BLOCKED');
    assert.deepStrictEqual(emptyPos.missingEvalKinds, ['positive']);
  });

  it('HONESTY CONTROL: returns NOT CHECKED for unknown skills or unavailable document text', () => {
    assert.strictEqual(validateStage3SkillDocument('nonexistent', CLEAN_DOCS['red-main'], BOTH_EVALS).status, 'NOT CHECKED');
    assert.strictEqual(validateStage3SkillDocument('__proto__', CLEAN_DOCS['red-main'], BOTH_EVALS).status, 'NOT CHECKED');
    assert.strictEqual(validateStage3SkillDocument('red-main', null, BOTH_EVALS).status, 'NOT CHECKED');
    assert.strictEqual(parseSkillFrontmatter('---\nbad line without colon\n---\n').ok, false);
  });
});

describe('[GT-F.157] auditStage3SkillsDirectory real tree and disk controls', () => {
  it('REAL REPO CHECK: audits .claude/skills/ and passes all 3 stage-3 skills', () => {
    const audit = auditStage3SkillsDirectory(REPO_SKILLS_ROOT);
    assert.strictEqual(audit.status, 'PASSED', JSON.stringify(audit.skills, null, 2));
    assert.deepStrictEqual(audit.summary, { passed: 3, blocked: 0, notChecked: 0, total: 3 });
    for (const name of STAGE3_SKILL_NAMES) {
      assert.strictEqual(audit.skills[name].status, 'PASSED');
      assert.deepStrictEqual(audit.skills[name].missingEvalKinds, []);
    }
  });

  it('HONESTY CONTROL: returns NOT CHECKED when skillsRoot is missing, empty, or not a directory', () => {
    const missing = auditStage3SkillsDirectory(path.join(makeTempDir('gt-f157-missing-'), 'does-not-exist'));
    assert.strictEqual(missing.status, 'NOT CHECKED');
    assert.strictEqual(missing.summary.notChecked, 3);
    assert.strictEqual(auditStage3SkillsDirectory('').status, 'NOT CHECKED');

    const filePath = path.join(makeTempDir('gt-f157-file-'), 'not-a-dir.md');
    fs.writeFileSync(filePath, 'hello\n', 'utf8');
    assert.strictEqual(auditStage3SkillsDirectory(filePath).status, 'NOT CHECKED');
  });

  it('NEGATIVE CONTROL: blocks when a required skill or eval file is missing or blank on disk', () => {
    const root = plantSkillsDir({
      'red-main/SKILL.md': CLEAN_DOCS['red-main'],
      'red-main/evals/positive.md': 'positive case\n',
      'red-main/evals/negative.md': 'negative case\n',
      'sync-surfaces/SKILL.md': CLEAN_DOCS['sync-surfaces'],
      'sync-surfaces/evals/positive.md': 'positive case\n',
      'sync-surfaces/evals/negative.md': '   \n',
    });
    const audit = auditStage3SkillsDirectory(root);
    assert.strictEqual(audit.status, 'BLOCKED');
    assert.strictEqual(audit.skills['red-main'].status, 'PASSED');
    assert.strictEqual(audit.skills['sync-surfaces'].status, 'BLOCKED');
    assert.deepStrictEqual(audit.skills['sync-surfaces'].missingEvalKinds, ['negative']);
    assert.strictEqual(audit.skills['adr-author'].status, 'BLOCKED');
    assert.ok(audit.skills['adr-author'].violations.includes('SKILL.md missing'));
  });
});
