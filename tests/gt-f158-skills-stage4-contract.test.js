'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { STATES, STAGE4_SKILLS, auditSkillsStage4 } = require('../src/core/skills-stage4-contract');

const REPO = path.join(__dirname, '..');
const STAGE4_CLI = path.join(REPO, 'scripts', 'ops', 'skills-stage4-check.js');

function plantRepo(files) {
  const root = makeTempDir('gt-f158-');
  for (const [rel, body] of Object.entries(files)) {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, body, 'utf8');
  }
  return root;
}

function validFixture(overrides = {}) {
  const base = {
    'DESIGN.md': '# DESIGN\nToken constitution.\n',
    '.claude/skills/README.md':
      '| 10 | `design-system` | `.tsx` or `.css` diff | GT-F.158 | not checked |\n'
      + '| 11 | `page-2026` | new page, redesign | GT-F.158 | not checked |\n'
      + '| 12 | `public-copy` | website copy | GT-F.158 | not checked |\n',
    '.claude/skills/design-system/SKILL.md':
      '---\nname: design-system\ndescription: Enforce DESIGN.md tokens on UI diffs without touching CSS.\n---\n'
      + '# design-system\n## Steps\n'
      + '1. Read `DESIGN.md` tokens and run `tests/no-hardcoded-color-literals.test.js`.\n'
      + '2. Trigger on `.tsx` or `.css` diffs; never edit `.css` files directly.\n'
      + '3. Report clean, found, or NOT CHECKED.\n',
    '.claude/skills/design-system/evals/positive.md': 'Planted hardcoded #333 color literal.\n',
    '.claude/skills/design-system/evals/negative.md': 'Clean token-only component.\n',
    '.claude/skills/page-2026/SKILL.md':
      '---\nname: page-2026\ndescription: Hold new or reworked pages to Quality Bar sections 4 and 9 to 11.\n---\n'
      + '# page-2026\n## Checklist\n'
      + '1. Verify Quality Bar §4 and §9-§11 across states, responsive widths, and metadata.\n'
      + '2. Print NOT CHECKED whenever Chrome or Lighthouse is unavailable.\n',
    '.claude/skills/page-2026/evals/positive.md': 'Planted page missing failed state.\n',
    '.claude/skills/page-2026/evals/negative.md': 'Clean page passing E2E and all states.\n',
    '.claude/skills/public-copy/SKILL.md':
      '---\nname: public-copy\ndescription: Draft customer-facing copy only; Boss Rule 8 publishing stays with Craig.\n---\n'
      + '# public-copy\n## Steps\n'
      + '1. Produce drafts only and log every claim in a claims register.\n'
      + '2. Boss Rule 8: Craig approval is required before publishing taglines or positioning.\n'
      + '3. Report clean, found, or NOT CHECKED.\n',
    '.claude/skills/public-copy/evals/positive.md': 'Planted draft naming a model vendor.\n',
    '.claude/skills/public-copy/evals/negative.md': 'Clean factual-sync draft.\n',
  };
  const merged = { ...base, ...overrides };
  for (const [k, v] of Object.entries(merged)) if (v === null) delete merged[k];
  return merged;
}

describe('GT-F.158 ADR-014 Stage 4 skills contract', () => {
  it('negative control: valid stage-4 skill set emits PASSED', () => {
    const report = auditSkillsStage4(plantRepo(validFixture()));
    assert.equal(report.status, STATES.PASSED);
    assert.deepEqual(report.summary, { total: 3, passed: 3, blocked: 0, notChecked: 0 });
    assert.deepEqual(report.skills.map((s) => s.name), STAGE4_SKILLS);
    assert.ok(report.skills.every((s) => s.status === STATES.PASSED && s.findings.length === 0));
  });

  it('missing skill directory emits NOT CHECKED (never silently PASSED)', () => {
    const report = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/public-copy/SKILL.md': null,
      '.claude/skills/public-copy/evals/positive.md': null,
      '.claude/skills/public-copy/evals/negative.md': null,
    })));
    assert.equal(report.status, STATES.NOT_CHECKED);
    assert.deepEqual(report.summary, { total: 3, passed: 2, blocked: 0, notChecked: 1 });
    assert.equal(report.skills.find((s) => s.name === 'public-copy').status, STATES.NOT_CHECKED);
  });

  it('malformed skill frontmatter, caps, sections, evals, and README listing emit BLOCKED', () => {
    const longDesc = 'x'.repeat(305);
    const longBody = Array.from({ length: 82 }, (_, i) => `line ${i}`).join('\n');
    const report = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/README.md': '| 11 | `page-2026` | x | not checked |\n| 12 | `public-copy` | x | not checked |\n',
      '.claude/skills/design-system/SKILL.md': `---\nname: wrong\ndescription: ${longDesc}\n---\n${longBody}\n`,
      '.claude/skills/design-system/evals/positive.md': null,
      '.claude/skills/design-system/evals/negative.md': '   \n',
    })));
    assert.equal(report.status, STATES.BLOCKED);
    const joined = report.skills[0].findings.join('\n');
    for (const want of ['does not match', 'exceeds 300', 'exceeds 80', 'procedural section', 'NOT CHECKED', 'not listed', 'evals/positive.md missing', 'evals/negative.md is empty']) {
      assert.ok(joined.includes(want), `expected finding containing "${want}", got:\n${joined}`);
    }
  });

  it('design-system control pair: blocks missing DESIGN.md ref, missing root DESIGN.md, CSS files, and CSS edits', () => {
    const missingRef = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/design-system/SKILL.md': '---\nname: design-system\ndescription: UI rules.\n---\n## Steps\n1. Check tokens.\n2. NOT CHECKED.\n',
    })));
    assert.equal(missingRef.status, STATES.BLOCKED);
    assert.ok(missingRef.skills[0].findings.some((f) => f.includes('DESIGN.md')));

    const missingDoc = auditSkillsStage4(plantRepo(validFixture({ 'DESIGN.md': null })));
    assert.equal(missingDoc.status, STATES.BLOCKED);
    assert.ok(missingDoc.skills[0].findings.some((f) => f.includes('DESIGN.md missing')));

    const cssShipped = auditSkillsStage4(plantRepo(validFixture({ '.claude/skills/design-system/override.css': 'body {}\n' })));
    assert.equal(cssShipped.status, STATES.BLOCKED);
    assert.ok(cssShipped.skills[0].findings.some((f) => f.includes('not ship CSS')));

    const cssEdit = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/design-system/SKILL.md': '---\nname: design-system\ndescription: DESIGN.md tokens.\n---\n## Steps\n1. Read DESIGN.md tokens.\n2. Edit website/app/globals.css directly.\n3. NOT CHECKED.\n',
    })));
    assert.equal(cssEdit.status, STATES.BLOCKED);
    assert.ok(cssEdit.skills[0].findings.some((f) => f.includes('direct CSS edits')));
  });

  it('page-2026 control pair: blocks missing Quality Bar or sections 4 and 9-11; allows references', () => {
    const missing4 = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/page-2026/SKILL.md': '---\nname: page-2026\ndescription: Quality Bar.\n---\n## Steps\n1. Check Quality Bar §9-§11.\n2. NOT CHECKED.\n',
    })));
    assert.equal(missing4.status, STATES.BLOCKED);
    assert.ok(missing4.skills[1].findings.some((f) => f.includes('section(s): 4')));

    const missing11 = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/page-2026/SKILL.md': '---\nname: page-2026\ndescription: Quality Bar.\n---\n## Steps\n1. Check Quality Bar sections 4 and 9 to 10.\n2. NOT CHECKED.\n',
    })));
    assert.equal(missing11.status, STATES.BLOCKED);
    assert.ok(missing11.skills[1].findings.some((f) => f.includes('11')));

    const viaRef = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/page-2026/SKILL.md': '---\nname: page-2026\ndescription: Build pages.\n---\n## Steps\n1. Follow references/checklist.md.\n2. Print NOT CHECKED when skipped.\n',
      '.claude/skills/page-2026/references/checklist.md': 'Enforce Quality Bar sections 4 and 9 to 11.\n',
    })));
    assert.equal(viaRef.status, STATES.PASSED);
  });

  it('public-copy control pair: blocks missing drafts-only, Boss Rule 8, human gate, or auto-publish', () => {
    const noGuards = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/public-copy/SKILL.md': '---\nname: public-copy\ndescription: Write marketing copy.\n---\n## Steps\n1. Publish site copy.\n2. Report NOT CHECKED.\n',
    })));
    assert.equal(noGuards.status, STATES.BLOCKED);
    const joined = noGuards.skills[2].findings.join('\n');
    for (const want of ['drafts-only', 'Boss Rule 8', 'human/Craig approval']) {
      assert.ok(joined.includes(want), `expected "${want}" in:\n${joined}`);
    }

    const bypass = auditSkillsStage4(plantRepo(validFixture({
      '.claude/skills/public-copy/SKILL.md': '---\nname: public-copy\ndescription: Drafts only under Boss Rule 8.\n---\n## Steps\n1. Drafts only; Craig approval required.\n2. Auto-publish updates under Boss Rule 8.\n3. NOT CHECKED.\n',
    })));
    assert.equal(bypass.status, STATES.BLOCKED);
    assert.ok(bypass.skills[2].findings.some((f) => f.includes('without Boss Rule 8 approval')));
  });

  it('unreadable or missing root and unreadable manifests emit NOT CHECKED', () => {
    assert.equal(auditSkillsStage4('').status, STATES.NOT_CHECKED);
    assert.equal(auditSkillsStage4(path.join(makeTempDir('gt-f158-missing-'), 'nope')).status, STATES.NOT_CHECKED);
    const fileRoot = path.join(makeTempDir('gt-f158-file-'), 'not-a-dir.txt');
    fs.writeFileSync(fileRoot, 'hi\n', 'utf8');
    assert.equal(auditSkillsStage4(fileRoot).status, STATES.NOT_CHECKED);
    assert.equal(auditSkillsStage4(makeTempDir('gt-f158-noskills-')).status, STATES.NOT_CHECKED);

    const badManifestRoot = plantRepo(validFixture({ '.claude/skills/README.md': null }));
    fs.mkdirSync(path.join(badManifestRoot, '.claude/skills/README.md'));
    const badManifest = auditSkillsStage4(badManifestRoot);
    assert.equal(badManifest.status, STATES.NOT_CHECKED);
    assert.ok(badManifest.reasons.some((r) => r.includes('README.md unreadable')));
  });

  it('real-repo read-only audit of current checkout passes all 3 Stage 4 skills with honest README state', () => {
    const report = auditSkillsStage4(REPO);
    assert.equal(report.stage, 'stage-4');
    assert.equal(report.planRow, 'GT-F.158');
    assert.equal(report.designDocPresent, true);
    assert.equal(report.readmePresent, true);
    assert.equal(report.skills.length, 3);
    assert.equal(report.status, STATES.PASSED);
    assert.deepEqual(report.summary, { total: 3, passed: 3, blocked: 0, notChecked: 0 });
    for (const skill of report.skills) {
      assert.equal(skill.status, STATES.PASSED, `${skill.name} findings: ${skill.findings.join('; ')}`);
      assert.equal(skill.readmeState, 'not checked');
    }
  });

  it('production CLI scripts/ops/skills-stage4-check.js exits 0 on repo, 1 on blocked fixture, 2 on missing root', () => {
    const passRes = spawnSync(process.execPath, [STAGE4_CLI, '--root', REPO, '--json'], { encoding: 'utf8', timeout: 10000 });
    assert.equal(passRes.status, 0, passRes.stdout + passRes.stderr);
    const parsed = JSON.parse(passRes.stdout);
    assert.equal(parsed.status, STATES.PASSED);
    assert.deepEqual(parsed.summary, { total: 3, passed: 3, blocked: 0, notChecked: 0 });

    const brokenRoot = plantRepo(validFixture({
      '.claude/skills/public-copy/SKILL.md': '---\nname: public-copy\ndescription: Write copy.\n---\n## Steps\n1. Auto-publish copy.\n2. NOT CHECKED.\n',
    }));
    const blockRes = spawnSync(process.execPath, [STAGE4_CLI, '--root', brokenRoot], { encoding: 'utf8', timeout: 10000 });
    assert.equal(blockRes.status, 1, blockRes.stdout + blockRes.stderr);
    assert.match(blockRes.stdout, /skills-stage4: BLOCKED/);

    const missingRes = spawnSync(process.execPath, [STAGE4_CLI, '--root', makeTempDir('gt-f158-cli-empty-')], { encoding: 'utf8', timeout: 10000 });
    assert.equal(missingRes.status, 2, missingRes.stdout + missingRes.stderr);
    assert.match(missingRes.stdout, /skills-stage4: NOT CHECKED/);
  });
});
