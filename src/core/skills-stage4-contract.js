'use strict';
/**
 * ADR-014 Stage 4 skills contract verifier (GT-F.158).
 * Audits design-system, page-2026, and public-copy under .claude/skills/
 * read-only with strict three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */

const fs = require('fs');
const path = require('path');

const STATES = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const STAGE4_SKILLS = Object.freeze(['design-system', 'page-2026', 'public-copy']);
const REQUIRED_EVALS = Object.freeze(['positive.md', 'negative.md']);
const REQUIRED_QB_SECTIONS = Object.freeze([4, 9, 10, 11]);
const PROCEDURAL_HEADINGS = new Set(['steps', 'order', 'checklist', 'procedure']);
const MAX_SKILL_LINES = 80;
const MAX_DESCRIPTION_CHARS = 300;

function safeStat(targetPath) {
  try { return { ok: true, stat: fs.statSync(targetPath) }; } catch (err) { return { ok: false, code: err && err.code ? err.code : 'ERR_STAT' }; }
}

function safeReadText(filePath) {
  try { return { ok: true, text: fs.readFileSync(filePath, 'utf8') }; } catch (err) { return { ok: false, code: err && err.code ? err.code : 'ERR_READ' }; }
}

function parseFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim()) continue;
    const kv = /^([a-z][a-z0-9-]*):\s*(.*)$/.exec(line);
    if (!kv) return null;
    fields[kv[1]] = kv[2].trim();
  }
  return fields;
}

function extractH2Headings(text) {
  const headings = new Set();
  for (const line of text.split(/\r?\n/)) {
    const match = /^##\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    const firstWord = match[1].trim().toLowerCase().split(/[\s(:]/)[0];
    if (firstWord) headings.add(firstWord);
  }
  return headings;
}

function walkSkillFiles(dirPath, out, errors) {
  let entries;
  try { entries = fs.readdirSync(dirPath, { withFileTypes: true }); } catch (err) {
    errors.push(`unreadable directory ${dirPath}: ${err && err.code ? err.code : String(err)}`);
    return;
  }
  for (const entry of entries) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) walkSkillFiles(full, out, errors);
    else out.push(full);
  }
}

function parseReadmeEntry(readmeText, skillName) {
  if (typeof readmeText !== 'string') return { listed: false, state: 'unknown' };
  const needle = '`' + skillName + '`';
  for (const line of readmeText.split(/\r?\n/)) {
    if (!line.includes(needle)) continue;
    const lower = line.toLowerCase();
    if (lower.includes('not built')) return { listed: true, state: 'not built' };
    if (lower.includes('not checked')) return { listed: true, state: 'not checked' };
    if (lower.includes('checked')) return { listed: true, state: 'checked' };
    return { listed: true, state: 'listed' };
  }
  return { listed: false, state: 'unlisted' };
}

function extractQualityBarSections(text) {
  const lower = text.toLowerCase();
  const hasQualityBar = lower.includes('quality bar');
  const covered = new Set();
  const lines = lower.split(/\r?\n/).filter((l) => l.includes('quality bar') || l.includes('§') || /\bsections?\b/.test(l));
  for (const line of lines) {
    for (const m of line.matchAll(/§?(\d{1,2})\s*(?:-|–|—|\bto\b)\s*§?(\d{1,2})/g)) {
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start >= 1 && end <= 20 && start <= end) for (let n = start; n <= end; n += 1) covered.add(n);
    }
    for (const m of line.matchAll(/§\s*(\d{1,2})\b/g)) {
      const n = Number(m[1]);
      if (n >= 1 && n <= 20) covered.add(n);
    }
    for (const m of line.matchAll(/\bsections?\s+([^.;\n]+)/g)) {
      for (const num of m[1].matchAll(/\b(\d{1,2})\b/g)) {
        const n = Number(num[1]);
        if (n >= 1 && n <= 20) covered.add(n);
      }
    }
  }
  return { hasQualityBar, covered };
}

function checkDesignSystem(ctx) {
  const { combinedText, skillFiles, designDocPresent, findings } = ctx;
  if (!designDocPresent) findings.push('DESIGN.md missing at repository root');
  if (!combinedText.includes('DESIGN.md')) findings.push('design-system must reference DESIGN.md');
  if (!/\btokens?\b|no-hardcoded-color-literals/i.test(combinedText)) findings.push('design-system must enforce DESIGN.md tokens or color-literal rules');
  const cssFiles = skillFiles.filter((f) => /\.(?:css|scss|sass|less)$/i.test(f));
  if (cssFiles.length > 0) findings.push(`design-system must not ship CSS files (${cssFiles.length} found)`);
  const mutateRe = /\b(?:edit|modify|update|write|overwrite|mutate|patch)\b/;
  const negateRe = /\b(?:never|without|avoid|read-only|zero-touch|no\s+direct)\b|do\s+not|don't|must\s+not/;
  for (const line of combinedText.split(/\r?\n/)) {
    const lower = line.toLowerCase();
    if ((lower.includes('.css') || lower.includes('stylesheet')) && mutateRe.test(lower) && !negateRe.test(lower)) {
      findings.push('design-system must not instruct direct CSS edits');
      break;
    }
  }
}

function checkPage2026(ctx) {
  const { combinedText, findings } = ctx;
  const { hasQualityBar, covered } = extractQualityBarSections(combinedText);
  if (!hasQualityBar) findings.push('page-2026 must reference Quality Bar');
  const missing = REQUIRED_QB_SECTIONS.filter((n) => !covered.has(n));
  if (missing.length > 0) findings.push(`page-2026 missing Quality Bar section(s): ${missing.join(', ')}`);
}

function checkPublicCopy(ctx) {
  const lower = ctx.combinedText.toLowerCase();
  if (!/\bdrafts?[\s-]+only\b|\bonly\s+drafts?\b|\bproduces\s+drafts?\b/.test(lower)) ctx.findings.push('public-copy must explicitly declare drafts-only boundary');
  if (!/\bboss\s+rule\s+8\b/.test(lower)) ctx.findings.push('public-copy must explicitly reference Boss Rule 8');
  if (!/\b(?:craig|human\s+approval|owner\s+approval|approving|approval\s+required)\b/.test(lower)) ctx.findings.push('public-copy must require human/Craig approval before publishing');
  if (/\b(?:auto-publish|publish\s+without\s+approval|bypass\s+boss\s+rule\s+8)\b/.test(lower)) ctx.findings.push('public-copy must not permit publishing without Boss Rule 8 approval');
}

const DOMAIN_VALIDATORS = Object.freeze({ 'design-system': checkDesignSystem, 'page-2026': checkPage2026, 'public-copy': checkPublicCopy });

function checkEvals(skillDir, findings, notCheckedReasons) {
  const evalStatus = {};
  for (const file of REQUIRED_EVALS) {
    const read = safeReadText(path.join(skillDir, 'evals', file));
    if (!read.ok) {
      if (read.code === 'ENOENT') { findings.push(`evals/${file} missing`); evalStatus[file] = STATES.BLOCKED; }
      else { notCheckedReasons.push(`evals/${file} unreadable (${read.code})`); evalStatus[file] = STATES.NOT_CHECKED; }
    } else if (!read.text.trim()) {
      findings.push(`evals/${file} is empty`);
      evalStatus[file] = STATES.BLOCKED;
    } else {
      evalStatus[file] = STATES.PASSED;
    }
  }
  return evalStatus;
}

function readSkillReferences(skillDir, notCheckedReasons) {
  const refsDir = path.join(skillDir, 'references');
  const stat = safeStat(refsDir);
  if (!stat.ok || !stat.stat.isDirectory()) return '';
  const files = [];
  walkSkillFiles(refsDir, files, notCheckedReasons);
  const chunks = [];
  for (const file of files) {
    if (!file.endsWith('.md')) continue;
    const read = safeReadText(file);
    if (read.ok) chunks.push(read.text);
    else notCheckedReasons.push(`reference unreadable (${path.basename(file)}: ${read.code})`);
  }
  return chunks.join('\n');
}

function validateSkillDoc(skillName, text, findings) {
  const fm = parseFrontmatter(text);
  if (!fm || !fm.name || !fm.description) {
    findings.push('frontmatter must declare name and description');
  } else {
    if (fm.name !== skillName) findings.push(`frontmatter name "${fm.name}" does not match "${skillName}"`);
    if (fm.description.length > MAX_DESCRIPTION_CHARS) findings.push(`description exceeds ${MAX_DESCRIPTION_CHARS} chars`);
  }
  const lineCount = text.replace(/\r?\n$/, '').split(/\r?\n/).length;
  if (lineCount > MAX_SKILL_LINES) findings.push(`SKILL.md exceeds ${MAX_SKILL_LINES} lines (${lineCount})`);
  if (![...extractH2Headings(text)].some((h) => PROCEDURAL_HEADINGS.has(h))) {
    findings.push('SKILL.md missing procedural section (## Steps, ## Order, or ## Checklist)');
  }
  if (!text.includes('NOT CHECKED')) findings.push('SKILL.md missing three-state NOT CHECKED report requirement');
}

function auditSingleSkill(skillName, context) {
  const skillDir = path.join(context.skillsDir, skillName);
  const readmeInfo = parseReadmeEntry(context.readmeText, skillName);
  const findings = [];
  const notCheckedReasons = [];
  const dirStat = safeStat(skillDir);
  if (!dirStat.ok) {
    const why = dirStat.code === 'ENOENT' ? `skill directory missing (.claude/skills/${skillName}; README: ${readmeInfo.state})` : `skill directory unreadable (${dirStat.code})`;
    return { name: skillName, status: STATES.NOT_CHECKED, readmeState: readmeInfo.state, findings, notCheckedReasons: [why], evals: {} };
  }
  if (!dirStat.stat.isDirectory()) {
    return { name: skillName, status: STATES.BLOCKED, readmeState: readmeInfo.state, findings: ['skill path is not a directory'], notCheckedReasons, evals: {} };
  }
  const read = safeReadText(path.join(skillDir, 'SKILL.md'));
  if (!read.ok) {
    if (read.code === 'ENOENT') findings.push('SKILL.md missing');
    else notCheckedReasons.push(`SKILL.md unreadable (${read.code})`);
  } else validateSkillDoc(skillName, read.text, findings);
  if (context.readmePresent && !readmeInfo.listed) findings.push(`skill "${skillName}" not listed in .claude/skills/README.md`);
  const evals = checkEvals(skillDir, findings, notCheckedReasons);
  const skillFiles = [];
  walkSkillFiles(skillDir, skillFiles, notCheckedReasons);
  if (read.ok) {
    const refText = readSkillReferences(skillDir, notCheckedReasons);
    const combinedText = refText ? `${read.text}\n${refText}` : read.text;
    DOMAIN_VALIDATORS[skillName]({ combinedText, skillFiles, designDocPresent: context.designDocPresent, findings });
  }
  const status = findings.length > 0 ? STATES.BLOCKED : notCheckedReasons.length > 0 ? STATES.NOT_CHECKED : STATES.PASSED;
  return { name: skillName, status, readmeState: readmeInfo.state, findings, notCheckedReasons, evals };
}

function auditSkillsStage4(repoRoot) {
  const base = { stage: 'stage-4', adr: 'ADR-014', planRow: 'GT-F.158', repoRoot: null, status: STATES.NOT_CHECKED, designDocPresent: false, readmePresent: false, summary: { total: STAGE4_SKILLS.length, passed: 0, blocked: 0, notChecked: STAGE4_SKILLS.length }, reasons: [], skills: [] };
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) { base.reasons.push('repoRoot must be a non-empty path'); return base; }
  const resolvedRoot = path.resolve(repoRoot);
  base.repoRoot = resolvedRoot;
  const rootStat = safeStat(resolvedRoot);
  if (!rootStat.ok || !rootStat.stat.isDirectory()) { base.reasons.push(`repository root unavailable (${rootStat.ok ? 'ENOTDIR' : rootStat.code})`); return base; }
  const skillsDir = path.join(resolvedRoot, '.claude', 'skills');
  const skillsStat = safeStat(skillsDir);
  if (!skillsStat.ok || !skillsStat.stat.isDirectory()) { base.reasons.push(`.claude/skills directory unavailable (${skillsStat.ok ? 'ENOTDIR' : skillsStat.code})`); return base; }
  const designStat = safeStat(path.join(resolvedRoot, 'DESIGN.md'));
  const designDocPresent = designStat.ok && designStat.stat.isFile();
  const readmeRead = safeReadText(path.join(skillsDir, 'README.md'));
  const readmePresent = readmeRead.ok;
  let manifestBlocked = false;
  let manifestNotChecked = false;
  if (!readmeRead.ok) {
    if (readmeRead.code === 'ENOENT') { manifestBlocked = true; base.reasons.push('.claude/skills/README.md missing'); }
    else { manifestNotChecked = true; base.reasons.push(`.claude/skills/README.md unreadable (${readmeRead.code})`); }
  }
  const context = { skillsDir, designDocPresent, readmePresent, readmeText: readmeRead.ok ? readmeRead.text : null };
  const skills = STAGE4_SKILLS.map((name) => auditSingleSkill(name, context));
  const summary = { total: skills.length, passed: skills.filter((s) => s.status === STATES.PASSED).length, blocked: skills.filter((s) => s.status === STATES.BLOCKED).length, notChecked: skills.filter((s) => s.status === STATES.NOT_CHECKED).length };
  const status = manifestBlocked || summary.blocked > 0 ? STATES.BLOCKED : manifestNotChecked || summary.notChecked > 0 ? STATES.NOT_CHECKED : STATES.PASSED;
  return { ...base, status, designDocPresent, readmePresent, summary, skills };
}

module.exports = { STATES, STAGE4_SKILLS, REQUIRED_EVALS, REQUIRED_QB_SECTIONS, parseFrontmatter, extractQualityBarSections, auditSkillsStage4 };
