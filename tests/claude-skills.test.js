'use strict';
/**
 * Enforces ADR-014 section 4 on .claude/skills/ (GT-F.155).
 * checkSkills(root) is the one checker; the real tree and the planted
 * control skills below both go through it (Doctrine 3, 4).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const REPO = path.join(__dirname, '..');
const DOCTRINE_FILES = ['CLAUDE.md', 'docs/DOCTRINE.md', 'docs/ENGINEERING_STANDARD.md', 'DESIGN.md'];
const MAX_LINES = 80;
const MAX_DESC = 300;
const RUN = 25;
const EXT = /\.(js|mjs|cjs|json|md|sh|yml|yaml|ts|tsx|css|sql)$/;

function words(text) {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function grams(text) {
  const w = words(text);
  const out = new Set();
  for (let i = 0; i + RUN <= w.length; i++) out.add(w.slice(i, i + RUN).join(' '));
  return out;
}

function listFiles(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...listFiles(p));
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return null;
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([a-z-]+):\s*(.*)$/.exec(line);
    if (!kv) return null;
    fm[kv[1]] = kv[2].trim();
  }
  return fm;
}

function pathCandidates(text) {
  const stripped = text
    .replace(/```[\s\S]*?```/g, '')
    .split('\n').filter((l) => !/^Planned paths:/i.test(l)).join('\n');
  const found = [];
  for (const m of stripped.matchAll(/`([^`\n]+)`/g)) {
    for (const piece of m[1].split(/\s+/)) {
      if (/[*<>$(){}[\]|%=]|\.\.\./.test(piece) || piece.startsWith('/') || /^https?:/.test(piece)) continue;
      const clean = piece.replace(/#.*$/, '').replace(/[.,;:]+$/, '');
      if (clean.includes('/') || EXT.test(clean)) found.push(clean);
    }
  }
  return found;
}

function checkPaths(root, skillDir, text, name, problems) {
  for (const p of pathCandidates(text)) {
    if (p.startsWith('.claude/skills/')) continue;
    if (fs.existsSync(path.join(root, p)) || fs.existsSync(path.join(skillDir, p))) continue;
    problems.push(`${name}: dead path ${p}`);
  }
}

function checkSkill(root, skillsDir, name, doctrine, problems) {
  const dir = path.join(skillsDir, name);
  const file = path.join(dir, 'SKILL.md');
  if (!fs.existsSync(file)) { problems.push(`${name}: SKILL.md missing`); return; }
  const text = fs.readFileSync(file, 'utf8');
  const fm = parseFrontmatter(text);
  if (!fm || !fm.name || !fm.description) problems.push(`${name}: frontmatter needs name and description`);
  else {
    if (fm.name !== name) problems.push(`${name}: frontmatter name "${fm.name}" differs from directory`);
    if (fm.description.length > MAX_DESC) problems.push(`${name}: description over ${MAX_DESC} chars`);
  }
  if (text.replace(/\r?\n$/, '').split(/\r?\n/).length > MAX_LINES) problems.push(`${name}: SKILL.md over ${MAX_LINES} lines`);
  for (const e of ['positive', 'negative']) {
    if (!fs.existsSync(path.join(dir, 'evals', `${e}.md`))) problems.push(`${name}: evals/${e}.md missing`);
  }
  for (const f of listFiles(dir)) {
    const body = fs.readFileSync(f, 'utf8');
    checkPaths(root, dir, body, name, problems);
    for (const g of grams(body)) {
      if (doctrine.has(g)) { problems.push(`${name}: ${path.relative(dir, f)} copies ${RUN}+ words of doctrine`); break; }
    }
  }
}

function checkSkills(root) {
  const problems = [];
  const skillsDir = path.join(root, '.claude', 'skills');
  if (!fs.existsSync(skillsDir)) return ['.claude/skills is missing'];
  const doctrine = new Set();
  for (const rel of DOCTRINE_FILES) {
    const f = path.join(root, rel);
    if (fs.existsSync(f)) for (const g of grams(fs.readFileSync(f, 'utf8'))) doctrine.add(g);
  }
  const names = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  const readme = path.join(skillsDir, 'README.md');
  const readmeText = fs.existsSync(readme) ? fs.readFileSync(readme, 'utf8') : null;
  if (readmeText === null) problems.push('README.md missing');
  for (const name of names) {
    checkSkill(root, skillsDir, name, doctrine, problems);
    if (readmeText !== null && !readmeText.includes('`' + name + '`')) problems.push(`${name}: not listed in README.md`);
  }
  return problems;
}

function plant(files) {
  const root = makeTempDir('gt-skills-');
  for (const [rel, body] of Object.entries(files)) {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
  }
  return root;
}

const EVALS = {
  '.claude/skills/demo/evals/positive.md': 'planted defect\n',
  '.claude/skills/demo/evals/negative.md': 'clean case\n',
  '.claude/skills/README.md': '| `demo` | x |\n',
};
const skillMd = (body) => `---\nname: demo\ndescription: Use when demoing.\n---\n\n${body}\n`;

test('the real .claude/skills tree passes every ADR-014 rule', () => {
  const problems = checkSkills(REPO);
  assert.deepStrictEqual(problems, []);
  const names = fs.readdirSync(path.join(REPO, '.claude', 'skills'), { withFileTypes: true }).filter((e) => e.isDirectory());
  assert.ok(names.length >= 3, 'stage 1 ships at least three skills');
  for (const f of DOCTRINE_FILES) assert.ok(fs.existsSync(path.join(REPO, f)), `${f} must exist or the duplicate scan checks nothing`);
});

test('control: a clean planted skill passes', () => {
  const root = plant({ ...EVALS, 'CLAUDE.md': 'rules live here\n', '.claude/skills/demo/SKILL.md': skillMd('See `CLAUDE.md` for the rule.') });
  assert.deepStrictEqual(checkSkills(root), []);
});

test('control: a skill naming a dead path fails', () => {
  const root = plant({ ...EVALS, '.claude/skills/demo/SKILL.md': skillMd('Run `scripts/not-there.js` first.') });
  assert.ok(checkSkills(root).some((p) => p.includes('dead path scripts/not-there.js')));
});

test('control: a skill copying 25+ words of doctrine fails', () => {
  const rule = Array.from({ length: 30 }, (_, i) => `word${i}`).join(' ');
  const root = plant({ ...EVALS, 'docs/DOCTRINE.md': `Intro. ${rule} outro.\n`, '.claude/skills/demo/SKILL.md': skillMd(rule) });
  assert.ok(checkSkills(root).some((p) => p.includes('copies 25+ words')));
});

test('control: 24 shared words stay quiet (the boundary)', () => {
  const rule = Array.from({ length: 24 }, (_, i) => `word${i}`).join(' ');
  const root = plant({ ...EVALS, 'docs/DOCTRINE.md': `${rule}\n`, '.claude/skills/demo/SKILL.md': skillMd(rule) });
  assert.deepStrictEqual(checkSkills(root), []);
});

test('control: bad frontmatter, long description, long body, missing eval and unlisted skill each fail', () => {
  const long = 'x'.repeat(301);
  const body = Array.from({ length: 90 }, (_, i) => `line ${i}`).join('\n');
  const root = plant({
    '.claude/skills/README.md': 'empty\n',
    '.claude/skills/demo/SKILL.md': `---\nname: other\ndescription: ${long}\n---\n${body}\n`,
  });
  const p = checkSkills(root).join('\n');
  for (const want of ['differs from directory', 'description over 300', 'over 80 lines', 'evals/positive.md missing', 'evals/negative.md missing', 'not listed in README']) {
    assert.ok(p.includes(want), `expected finding: ${want}`);
  }
});

test('control: a path under Planned paths is exempt', () => {
  const root = plant({ ...EVALS, '.claude/skills/demo/SKILL.md': skillMd('Planned paths: `scripts/later.js`') });
  assert.deepStrictEqual(checkSkills(root), []);
});
