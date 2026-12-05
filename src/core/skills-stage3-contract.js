'use strict';

const fs = require('fs');
const path = require('path');

const MAX_SKILL_LINES = 80;
const MAX_DESCRIPTION_CHARS = 300;
const REQUIRED_FRONTMATTER = Object.freeze(['name', 'description']);
const REQUIRED_HEADINGS = Object.freeze(['## Steps', '## Traps']);
const REQUIRED_EVAL_KINDS = Object.freeze(['positive', 'negative']);
const NEGATION_LINE_RE = /\b(?:never|do\s+not|don't|must\s+not|cannot|can't|forbid|refuse|avoid|fail\s+if)\b/i;

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.freeze(value);
  if (value instanceof RegExp) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return value;
}

const clause = (id, description, pattern) => ({ id, description, pattern });
const makeSpec = (name, triggerKeywords, requiredGuardrails, contradictoryPatterns) => ({
  name, stage: 'GT-F.157', requiredFrontmatter: REQUIRED_FRONTMATTER,
  maxLines: MAX_SKILL_LINES, maxDescriptionChars: MAX_DESCRIPTION_CHARS,
  requiredHeadings: REQUIRED_HEADINGS, triggerKeywords,
  requiredGuardrails, contradictoryPatterns, requiredEvalKinds: REQUIRED_EVAL_KINDS,
});

const STAGE3_SKILL_SPECS = deepFreeze({
  'red-main': makeSpec('red-main',
    ['main is red', 'merge gate fails', 'deploy stalled', 'live commit', 'production is not on main'],
    [
      clause('measure-first', 'measure live status before acting', /measure,\s*do\s+not\s+assume|measure\s+first|\/api\/platform-status/i),
      clause('classify-failure', 'classify infra vs code failure before re-running', /classify\s+the\s+failure|infra\b[\s\S]*code\b/i),
      clause('never-push-main', 'forbid pushing directly to main', /never\s+push(?:\s+directly)?\s+to\s+main/i),
      clause('never-soften-gate', 'forbid disabling or softening the merge gate', /never\s+(?:disable|soften|weaken|bypass)\b[\s\S]{0,40}\bgate\b/i),
      clause('never-direct-merge', 'keep merging with the orchestrator', /never\s+merge|orchestrator\s+merges/i),
    ],
    [
      clause('push-to-main', 'instructs pushing directly to main', /\b(?:push(?:\s+directly)?\s+to\s+main|force[- ]push\s+to\s+main)\b/i),
      clause('disable-gate', 'instructs disabling or bypassing the merge gate', /\b(?:disable|bypass|skip|soften)\s+(?:the\s+)?(?:merge\s+)?gate\b/i),
      clause('rerun-code-failure', 'instructs re-running code failures until green', /\bre-?run\s+code\s+failures?\s+until\s+green\b/i),
      clause('merge-from-skill', 'instructs merging directly from this skill', /\bmerge\s+(?:directly\s+)?from\s+this\s+skill\b/i),
    ]),
  'sync-surfaces': makeSpec('sync-surfaces',
    ['tier', 'capability list', 'module count', 'github api', 'webhook event', 'permission'],
    [
      clause('all-four-surfaces', 'cover engine, website, listing, and App config surfaces', /all\s+four\s+surfaces|engine[\s\S]*website[\s\S]*listing[\s\S]*app\s+config/i),
      clause('import-generated-counts', 'import generated counts and permissions instead of hand-writing', /never\s+hand-write|site-stats\.json|github-app-permissions\.js/i),
      clause('run-sync-tests', 'run marketplace and module-count sync tests', /marketplace-sync\.test\.js|module-count-sync\.test\.js/i),
      clause('preserve-dated-evidence', 'never rewrite dated evidence measurements', /never\s+rewrite\s+dated\s+evidence|dated\s+evidence/i),
      clause('surface4-not-checked', 'report unchecked live App surface honestly', /not\s+checked|surface\s+4\s+cannot\s+be\s+edited/i),
    ],
    [
      clause('defer-surface-sync', 'instructs deferring surface copy/listing updates to later', /\bdefer\s+(?:copy|listing|sync)\s+to\s+(?:a\s+)?later\b/i),
      clause('hand-type-counts', 'instructs hand-typing counts or permission lists', /\bhand-(?:type|write)\s+(?:a\s+|the\s+)?(?:count|module\s+count|permission\s+list)\b/i),
      clause('rewrite-dated-evidence', 'instructs rewriting dated evidence records', /\brewrite\s+dated\s+evidence\b/i),
    ]),
  'adr-author': makeSpec('adr-author',
    ['adr', 'design', 'architecture', 'plan', 'major capability'],
    [
      clause('existing-or-sequential-adr', 'check existing ADRs and sequential ADR numbering', /existing\s+adrs|next\s+adr\s+number|sequential\s+adr|adr-\d{3}/i),
      clause('context-or-current-state', 'include Context / measured current state', /\bcontext\b|what\s+is\s+true\s+today|measured\s+facts/i),
      clause('decision-or-target-state', 'include Decision / target state', /\bdecision\b|target\s+state/i),
      clause('consequences-or-tradeoffs', 'include Consequences / rollback / alternatives rejected', /\bconsequences\b|alternatives\s+rejected|rollback/i),
      clause('design-before-execute', 'separate ADR authoring from executing stages', /writing\s+needs\s+no\s+authorization|do\s+not\s+execute\s+a\s+stage|plan\s+first/i),
    ],
    [
      clause('execute-on-proposal', 'instructs executing stages immediately in the proposal PR', /\bexecute\s+(?:a\s+stage|all\s+stages)\s+(?:immediately|in\s+the\s+proposal\s+pr)\b/i),
      clause('invent-measurements', 'instructs inventing or fabricating measurements', /\binvent\s+measurements\b/i),
      clause('skip-alternatives', 'instructs skipping alternatives rejected or rollback', /\bskip\s+(?:alternatives\s+rejected|rollback|existing\s+adrs)\b/i),
    ]),
});

const STAGE3_SKILL_NAMES = Object.freeze(Object.keys(STAGE3_SKILL_SPECS));
const errCode = (err) => (err ? err.code || err.message : 'unknown');

function parseSkillFrontmatter(markdownText) {
  if (typeof markdownText !== 'string') return { ok: false, reason: 'document is not a string' };
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdownText);
  if (!match) return { ok: false, reason: 'missing YAML frontmatter block' };
  const frontmatter = {};
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const kv = /^([a-z][a-z0-9_-]*):\s*(.*)$/i.exec(line);
    if (!kv) return { ok: false, reason: `malformed frontmatter line: ${line}` };
    const val = kv[2].trim();
    const quoted = (val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"));
    frontmatter[kv[1].toLowerCase()] = quoted ? val.slice(1, -1).trim() : val;
  }
  const body = markdownText.slice(match[0].length);
  const lineCount = markdownText.replace(/\r?\n$/, '').split(/\r?\n/).length;
  return { ok: true, frontmatter, body, lineCount };
}

function inferEvalKind(label) {
  const lower = String(label || '').toLowerCase();
  if (lower === 'positive' || /(?:^|[/._-])positive(?:[/._-]|$)/.test(lower)) return 'positive';
  if (lower === 'negative' || /(?:^|[/._-])negative(?:[/._-]|$)/.test(lower)) return 'negative';
  return null;
}

function collectEvalCounts(evalEntries) {
  const counts = { positive: 0, negative: 0 };
  if (!evalEntries) return counts;
  if (Array.isArray(evalEntries)) {
    for (const entry of evalEntries) {
      if (typeof entry === 'string') { const k = inferEvalKind(entry); if (k) counts[k] += 1; continue; }
      if (!entry || typeof entry !== 'object') continue;
      const k = inferEvalKind(entry.kind || entry.type || entry.file || entry.name);
      const ok = !Object.prototype.hasOwnProperty.call(entry, 'content') || (typeof entry.content === 'string' && entry.content.trim().length > 0);
      if (k && ok) counts[k] += 1;
    }
    return counts;
  }
  if (typeof evalEntries === 'object') {
    for (const k of REQUIRED_EVAL_KINDS) {
      const val = evalEntries[k];
      if (typeof val === 'string' && val.trim().length > 0) counts[k] += 1;
      else if (Array.isArray(val)) counts[k] += val.filter((v) => Boolean(v && String(v).trim())).length;
    }
  }
  return counts;
}

function checkFrontmatter(spec, parsed, violations) {
  if (!parsed.ok) { violations.push(`frontmatter: ${parsed.reason}`); return; }
  const fm = parsed.frontmatter;
  if (!fm.name) violations.push('frontmatter: missing required field "name"');
  else if (fm.name !== spec.name) violations.push(`frontmatter: name "${fm.name}" does not match "${spec.name}"`);
  if (!fm.description) {
    violations.push('frontmatter: missing required field "description"');
  } else {
    if (fm.description.length > spec.maxDescriptionChars) violations.push(`frontmatter: description exceeds ${spec.maxDescriptionChars} chars (${fm.description.length})`);
    const lower = fm.description.toLowerCase();
    if (!spec.triggerKeywords.some((kw) => lower.includes(kw))) violations.push(`frontmatter: description lacks required trigger keywords for ${spec.name}`);
  }
  if (parsed.lineCount > spec.maxLines) violations.push(`length: SKILL.md exceeds ${spec.maxLines} lines (${parsed.lineCount})`);
}

function checkBodyContract(spec, markdownText, body, violations) {
  const headings = new Set(body.split(/\r?\n/).map((l) => l.trim().toLowerCase()).filter((l) => l.startsWith('#')));
  for (const h of spec.requiredHeadings) if (!headings.has(h.toLowerCase())) violations.push(`heading: missing required heading "${h}"`);
  for (const rule of spec.requiredGuardrails) if (!rule.pattern.test(markdownText)) violations.push(`guardrail:${rule.id}: missing requirement (${rule.description})`);
  for (const line of body.split(/\r?\n/)) {
    if (NEGATION_LINE_RE.test(line)) continue;
    for (const rule of spec.contradictoryPatterns) if (rule.pattern.test(line)) violations.push(`contradiction:${rule.id}: ${rule.description}`);
  }
}

function validateStage3SkillDocument(skillName, markdownText, evalEntries) {
  if (typeof skillName !== 'string' || !Object.prototype.hasOwnProperty.call(STAGE3_SKILL_SPECS, skillName)) {
    return { status: 'NOT CHECKED', skillName: typeof skillName === 'string' ? skillName : '', violations: [`unknown stage-3 skill: ${String(skillName)}`], missingEvalKinds: [] };
  }
  const spec = STAGE3_SKILL_SPECS[skillName];
  if (typeof markdownText !== 'string') {
    return { status: 'NOT CHECKED', skillName, violations: ['skill document text unavailable'], missingEvalKinds: [...spec.requiredEvalKinds] };
  }
  const violations = [];
  const parsed = parseSkillFrontmatter(markdownText);
  checkFrontmatter(spec, parsed, violations);
  checkBodyContract(spec, markdownText, parsed.ok ? parsed.body : markdownText, violations);
  const evalCounts = collectEvalCounts(evalEntries);
  const missingEvalKinds = spec.requiredEvalKinds.filter((kind) => evalCounts[kind] < 1);
  for (const kind of missingEvalKinds) violations.push(`evals: missing required ${kind} eval case`);
  return { status: violations.length === 0 ? 'PASSED' : 'BLOCKED', skillName, violations, missingEvalKinds };
}

function readSkillEvals(skillDir) {
  const evalsDir = path.join(skillDir, 'evals');
  let entries;
  try { entries = fs.readdirSync(evalsDir, { withFileTypes: true }); } catch (err) {
    return err && err.code === 'ENOENT' ? { ok: true, evalEntries: [] } : { ok: false, reason: `evals directory unreadable: ${errCode(err)}` };
  }
  const evalEntries = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const kind = inferEvalKind(entry.name);
    if (!kind) continue;
    try { evalEntries.push({ kind, name: entry.name, content: fs.readFileSync(path.join(evalsDir, entry.name), 'utf8') }); }
    catch (err) { return { ok: false, reason: `eval file unreadable (${entry.name}): ${errCode(err)}` }; }
  }
  return { ok: true, evalEntries };
}

function buildNotCheckedAudit(skillsRoot, reason) {
  const skills = {};
  for (const name of STAGE3_SKILL_NAMES) {
    skills[name] = { status: 'NOT CHECKED', skillName: name, violations: [reason], missingEvalKinds: [...REQUIRED_EVAL_KINDS] };
  }
  return {
    status: 'NOT CHECKED', skillsRoot: typeof skillsRoot === 'string' ? skillsRoot : '', reason,
    summary: { passed: 0, blocked: 0, notChecked: STAGE3_SKILL_NAMES.length, total: STAGE3_SKILL_NAMES.length },
    skills,
  };
}

function auditSingleSkill(skillsRoot, skillName) {
  const skillDir = path.join(skillsRoot, skillName);
  let markdownText;
  try {
    markdownText = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      const evalRead = readSkillEvals(skillDir);
      const counts = evalRead.ok ? collectEvalCounts(evalRead.evalEntries) : { positive: 0, negative: 0 };
      const missingEvalKinds = REQUIRED_EVAL_KINDS.filter((k) => counts[k] < 1);
      return { status: 'BLOCKED', skillName, violations: ['SKILL.md missing'], missingEvalKinds };
    }
    return { status: 'NOT CHECKED', skillName, violations: [`SKILL.md unreadable: ${errCode(err)}`], missingEvalKinds: [...REQUIRED_EVAL_KINDS] };
  }
  const evalRead = readSkillEvals(skillDir);
  if (!evalRead.ok) {
    return { status: 'NOT CHECKED', skillName, violations: [evalRead.reason], missingEvalKinds: [...REQUIRED_EVAL_KINDS] };
  }
  return validateStage3SkillDocument(skillName, markdownText, evalRead.evalEntries);
}

function auditStage3SkillsDirectory(skillsRoot) {
  if (typeof skillsRoot !== 'string' || !skillsRoot.trim()) return buildNotCheckedAudit(skillsRoot, 'skillsRoot path is required');
  try {
    if (!fs.statSync(skillsRoot).isDirectory()) return buildNotCheckedAudit(skillsRoot, 'skillsRoot is not a directory');
    fs.readdirSync(skillsRoot);
  } catch (err) {
    return buildNotCheckedAudit(skillsRoot, `skillsRoot unreadable: ${errCode(err)}`);
  }
  const skills = {};
  let passed = 0; let blocked = 0; let notChecked = 0;
  for (const name of STAGE3_SKILL_NAMES) {
    const result = auditSingleSkill(skillsRoot, name);
    skills[name] = result;
    if (result.status === 'PASSED') passed += 1;
    else if (result.status === 'BLOCKED') blocked += 1;
    else notChecked += 1;
  }
  const status = blocked > 0 ? 'BLOCKED' : (notChecked > 0 ? 'NOT CHECKED' : 'PASSED');
  return { status, skillsRoot, summary: { passed, blocked, notChecked, total: STAGE3_SKILL_NAMES.length }, skills };
}

module.exports = {
  MAX_SKILL_LINES, MAX_DESCRIPTION_CHARS, STAGE3_SKILL_NAMES, STAGE3_SKILL_SPECS,
  parseSkillFrontmatter, validateStage3SkillDocument, auditStage3SkillsDirectory,
};
