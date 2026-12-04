'use strict';

/**
 * ADR-014 §4 rule 6 headless skills eval verifier & README check-state auditor.
 * Enforces strict three-state honesty (PASSED / BLOCKED / NOT CHECKED).
 */
const fs = require('fs');
const path = require('path');

const STATUS = Object.freeze({ PASSED: 'PASSED', BLOCKED: 'BLOCKED', NOT_CHECKED: 'NOT CHECKED' });
const VALID_VERDICTS = new Set([STATUS.PASSED, STATUS.BLOCKED, STATUS.NOT_CHECKED]);
const MAX_FILE_BYTES = 1024 * 1024;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:Z|([+-]\d{2}:\d{2})))?$/;
const HEX_SHA_RE = /^[0-9a-f]{7,64}$/i;
const CLAIMED_PASS = new Set(['checked', 'passed', 'pass', 'verified', 'green', 'ok']);
const CLAIMED_BLOCK = new Set(['blocked', 'failed', 'fail']);
const CLAIMED_NOT_CHECKED = new Set(['not checked', 'unchecked', 'pending']);

function isValidIsoDate(value) {
  if (typeof value !== 'string') return false;
  const m = ISO_DATE_RE.exec(value.trim());
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return false;
  if (m[4] !== undefined && (Number(m[4]) > 23 || Number(m[5]) > 59 || Number(m[6]) > 59)) return false;
  return !Number.isNaN(new Date(value.trim()).getTime());
}

function isValidModel(value) {
  const t = typeof value === 'string' ? value.trim() : '';
  return t.length >= 2 && t.length <= 128 && !/[\r\n\0]/.test(t);
}

function validateProvenance(obj) {
  const rawCommit = obj.commit !== undefined ? obj.commit : obj.headSha;
  const rawRunId = obj.runId !== undefined ? obj.runId : obj.sessionId;
  let [commit, runId] = [null, null];
  if (rawCommit !== undefined && rawCommit !== null) {
    if (typeof rawCommit !== 'string' || !HEX_SHA_RE.test(rawCommit.trim())) return { ok: false, reason: 'Provenance commit must be a 7-64 char hex SHA' };
    commit = rawCommit.trim();
  }
  if (rawRunId !== undefined && rawRunId !== null) {
    if (typeof rawRunId !== 'string' || !rawRunId.trim() || rawRunId.trim().length > 128) return { ok: false, reason: 'Provenance runId must be a non-empty string (<= 128 chars)' };
    runId = rawRunId.trim();
  }
  if (!commit && !runId) return { ok: false, reason: 'Missing run provenance (commit or runId required)' };
  return { ok: true, provenance: { commit, runId } };
}

function normalizeVerdict(raw) {
  if (raw === undefined || raw === null) return { present: false, valid: false, verdict: null };
  const val = typeof raw === 'object' && !Array.isArray(raw) ? raw.verdict : raw;
  if (typeof val !== 'string' || !val.trim()) return { present: true, valid: false, verdict: String(val) };
  const upper = val.trim().toUpperCase();
  return { present: true, valid: VALID_VERDICTS.has(upper), verdict: upper };
}

function readBoundedUtf8(filePath) {
  let stat;
  try { stat = fs.lstatSync(filePath); } catch (err) {
    return err && err.code === 'ENOENT' ? { exists: false, ok: false, code: 'not-found' } : { exists: true, ok: false, code: 'file-unreadable', reason: err.code || err.message };
  }
  if (stat.isSymbolicLink()) return { exists: true, ok: false, code: 'symlink-refused', reason: 'Symlink refused' };
  if (!stat.isFile()) return { exists: true, ok: false, code: 'not-regular-file', reason: 'Not a regular file' };
  if (stat.size > MAX_FILE_BYTES) return { exists: true, ok: false, code: 'file-too-large', reason: 'File exceeds 1MB' };
  try { return { exists: true, ok: true, text: fs.readFileSync(filePath, 'utf8') }; }
  catch (err) { return { exists: true, ok: false, code: 'file-unreadable', reason: err.code || err.message }; }
}

function buildSkillRecord(entry, defaults) {
  const v = entry.verdicts && typeof entry.verdicts === 'object' ? entry.verdicts : entry;
  const pick = (a, b, fb) => (a !== undefined ? a : (b !== undefined ? b : fb));
  return {
    date: pick(entry.date, undefined, defaults.date),
    model: pick(entry.model, undefined, defaults.model),
    commit: pick(entry.commit, entry.headSha, defaults.commit),
    runId: pick(entry.runId, entry.sessionId, defaults.runId),
    positive: v.positive,
    negative: v.negative,
  };
}

function collectSkillRecords(data, defaults, options, reasons) {
  const skills = {};
  if (options.skillName) { skills[options.skillName] = buildSkillRecord(data, defaults); return skills; }
  if (data.skills !== undefined) {
    if (!data.skills || typeof data.skills !== 'object' || Array.isArray(data.skills)) reasons.push('RESULTS.json "skills" field must be an object map');
    else for (const [name, entry] of Object.entries(data.skills)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) reasons.push(`Invalid eval entry for "${name}"`);
      else skills[name] = buildSkillRecord(entry, defaults);
    }
  } else if (Array.isArray(data.results)) {
    for (const item of data.results) {
      if (!item || typeof item !== 'object' || typeof item.skill !== 'string' || !item.skill.trim()) reasons.push('Each "results" item requires a non-empty skill name');
      else skills[item.skill.trim()] = buildSkillRecord(item, defaults);
    }
  } else if (typeof data.skill === 'string' && data.skill.trim()) skills[data.skill.trim()] = buildSkillRecord(data, defaults);
  else reasons.push('RESULTS.json must define "skills" map, "results" array, or single "skill" entry');
  return skills;
}

function parseEvalResults(raw, options = {}) {
  let data = raw;
  if (typeof raw === 'string') {
    try { data = JSON.parse(raw); } catch (err) { return { ok: false, code: 'invalid-results-json', skills: {}, reasons: [`Malformed JSON: ${err.message}`] }; }
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, code: 'invalid-results-json', skills: {}, reasons: ['RESULTS.json root must be a JSON object'] };
  const reasons = [];
  if (!isValidIsoDate(data.date)) reasons.push('Invalid or missing ISO date in RESULTS.json');
  if (!isValidModel(data.model)) reasons.push('Invalid or missing model identifier in RESULTS.json');
  const prov = validateProvenance(data);
  if (!prov.ok) reasons.push(prov.reason);
  const defaults = { date: data.date, model: data.model, commit: prov.ok ? prov.provenance.commit : undefined, runId: prov.ok ? prov.provenance.runId : undefined };
  const skills = collectSkillRecords(data, defaults, options, reasons);
  return { ok: reasons.length === 0, code: reasons.length ? 'invalid-eval-metadata' : 'valid-results', date: data.date || null, model: data.model || null, provenance: prov.ok ? prov.provenance : null, skills, reasons };
}

function evaluateSkillResult(skillName, entry, evalFiles = null) {
  const empty = { skill: skillName, score: 0, positive: null, negative: null, date: null, model: null, provenance: null };
  if (evalFiles && (!evalFiles.hasPositiveFile || !evalFiles.hasNegativeFile)) {
    const missing = [!evalFiles.hasPositiveFile && 'evals/positive.md', !evalFiles.hasNegativeFile && 'evals/negative.md'].filter(Boolean);
    return { ...empty, status: STATUS.BLOCKED, code: 'missing-eval-definition', reasons: [`Missing control-pair file(s): ${missing.join(', ')}`] };
  }
  if (!entry) return { ...empty, status: STATUS.NOT_CHECKED, code: 'no-recorded-run', reasons: ['No recorded eval run in evals/RESULTS.json'] };
  const metaReasons = [];
  if (!isValidIsoDate(entry.date)) metaReasons.push('Invalid or missing ISO date');
  if (!isValidModel(entry.model)) metaReasons.push('Invalid or missing model identifier');
  const prov = validateProvenance(entry);
  if (!prov.ok) metaReasons.push(prov.reason);
  if (metaReasons.length) return { ...empty, status: STATUS.BLOCKED, code: 'invalid-eval-metadata', date: entry.date || null, model: entry.model || null, reasons: metaReasons };
  const [pos, neg] = [normalizeVerdict(entry.positive), normalizeVerdict(entry.negative)];
  const base = { skill: skillName, date: entry.date, model: entry.model.trim(), provenance: prov.provenance, positive: pos.verdict, negative: neg.verdict };
  if (!pos.present || !neg.present) {
    const missing = [!pos.present && 'positive', !neg.present && 'negative'].filter(Boolean);
    return { ...base, status: STATUS.BLOCKED, code: 'incomplete-eval-pair', score: 0, reasons: [`Incomplete eval control pair: missing ${missing.join(' and ')} verdict`] };
  }
  if (!pos.valid || !neg.valid) return { ...base, status: STATUS.BLOCKED, code: 'invalid-verdict', score: 0, reasons: ['Verdicts must be PASSED, BLOCKED, or NOT CHECKED'] };
  const score = ((pos.verdict === STATUS.PASSED ? 1 : 0) + (neg.verdict === STATUS.PASSED ? 1 : 0)) / 2;
  if (pos.verdict === STATUS.BLOCKED || neg.verdict === STATUS.BLOCKED) return { ...base, status: STATUS.BLOCKED, code: 'eval-failed', score, reasons: ['Control-pair eval reported BLOCKED'] };
  if (pos.verdict === STATUS.NOT_CHECKED || neg.verdict === STATUS.NOT_CHECKED) return { ...base, status: STATUS.NOT_CHECKED, code: 'eval-not-checked', score, reasons: ['Control-pair eval remains NOT CHECKED'] };
  return { ...base, status: STATUS.PASSED, code: 'verified-eval-pair', score: 1, reasons: [] };
}

function classifyReadmeState(rawState) {
  const norm = String(rawState || '').replace(/[*_`]/g, '').trim().toLowerCase();
  if (CLAIMED_PASS.has(norm)) return STATUS.PASSED;
  if (CLAIMED_BLOCK.has(norm)) return STATUS.BLOCKED;
  if (CLAIMED_NOT_CHECKED.has(norm)) return STATUS.NOT_CHECKED;
  return norm === 'not built' ? 'NOT BUILT' : 'UNKNOWN';
}

function parseReadmeCheckStates(markdown) {
  if (typeof markdown !== 'string') return [];
  const rows = [];
  let [skillCol, stateCol] = [-1, -1];
  const lines = markdown.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) { skillCol = -1; stateCol = -1; continue; }
    const cells = trimmed.slice(1, -1).split('|').map((c) => c.trim());
    if (cells.every((c) => /^:?-{2,}:?$/.test(c))) continue;
    if (skillCol === -1) {
      const lower = cells.map((c) => c.toLowerCase());
      const [sIdx, stIdx] = [lower.indexOf('skill'), lower.findIndex((c) => c === 'check state' || c === 'status' || c === 'state')];
      if (sIdx !== -1 && stIdx !== -1) { skillCol = sIdx; stateCol = stIdx; }
      continue;
    }
    const skill = (cells[skillCol] || '').replace(/`/g, '').trim();
    if (skill) rows.push({ skill, rawState: cells[stateCol] || '', claimedStatus: classifyReadmeState(cells[stateCol] || ''), line: i + 1 });
  }
  return rows;
}

function verifyReadmeCheckStates(readmeRows, evaluationsBySkill) {
  const map = evaluationsBySkill instanceof Map ? evaluationsBySkill : new Map(Object.entries(evaluationsBySkill || {}));
  const [findings, seen] = [[], new Set()];
  let [checkedClaims, verifiedClaims] = [0, 0];
  for (const row of readmeRows || []) {
    seen.add(row.skill);
    const ev = map.get(row.skill);
    if (row.claimedStatus === STATUS.PASSED) {
      checkedClaims += 1;
      if (!ev || ev.status !== STATUS.PASSED) findings.push({ code: 'unverified-readme-claim', skill: row.skill, status: STATUS.BLOCKED, message: `README claims "${row.rawState}" for "${row.skill}" without a verified passing control pair (actual: ${ev ? ev.status : 'UNBUILT'})` });
      else verifiedClaims += 1;
    } else if (row.claimedStatus === 'NOT BUILT' && ev) findings.push({ code: 'stale-readme-state', skill: row.skill, status: STATUS.BLOCKED, message: `README marks built skill "${row.skill}" as not built` });
    else if (row.claimedStatus === 'UNKNOWN') findings.push({ code: 'invalid-readme-state', skill: row.skill, status: STATUS.BLOCKED, message: `README has unrecognized check state "${row.rawState}" for "${row.skill}"` });
  }
  for (const skill of map.keys()) {
    if (!seen.has(skill)) findings.push({ code: 'missing-readme-entry', skill, status: STATUS.BLOCKED, message: `Built skill "${skill}" is missing from .claude/skills/README.md` });
  }
  return { status: findings.length ? STATUS.BLOCKED : STATUS.PASSED, findings, checkedClaims, verifiedClaims };
}

function loadResultsForRepo(absRoot, skillsDir, skillNames) {
  const [entries, sources, findings] = [new Map(), [], []];
  const candidates = [
    { filePath: path.join(absRoot, 'evals', 'RESULTS.json'), skillName: null },
    { filePath: path.join(skillsDir, 'evals', 'RESULTS.json'), skillName: null },
    ...skillNames.map((skillName) => ({ filePath: path.join(skillsDir, skillName, 'evals', 'RESULTS.json'), skillName })),
  ];
  for (const { filePath, skillName } of candidates) {
    const read = readBoundedUtf8(filePath);
    if (!read.exists) continue;
    const rel = path.relative(absRoot, filePath).split(path.sep).join('/');
    sources.push(rel);
    if (!read.ok) { findings.push({ code: read.code, skill: skillName, status: STATUS.BLOCKED, message: `${rel}: ${read.reason}` }); continue; }
    const parsed = parseEvalResults(read.text, skillName ? { skillName } : {});
    if (!parsed.ok) findings.push({ code: parsed.code, skill: skillName, status: STATUS.BLOCKED, message: `${rel}: ${parsed.reasons.join('; ')}` });
    for (const [k, v] of Object.entries(parsed.skills)) entries.set(k, v);
  }
  return { entries, sources, findings };
}

function emptyAudit(repoRoot, status, findings = []) {
  return { status, repoRoot, skillsDirExists: false, resultsPresent: false, resultsSources: [], summary: { totalSkills: 0, passed: 0, blocked: 0, notChecked: 0, readmeRows: 0, readmeCheckedClaims: 0, readmeVerifiedClaims: 0, readmeUnverifiedClaims: 0 }, skills: [], readme: [], findings };
}

function auditSkillsEvalState(repoRoot) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || repoRoot.includes('\0')) return emptyAudit('', STATUS.BLOCKED, [{ code: 'invalid-path', skill: null, status: STATUS.BLOCKED, message: 'repoRoot must be a non-empty path' }]);
  const absRoot = path.resolve(repoRoot);
  const skillsDir = path.join(absRoot, '.claude', 'skills');
  let dirStat;
  try { dirStat = fs.lstatSync(skillsDir); } catch (err) {
    return err && err.code === 'ENOENT' ? emptyAudit(absRoot, STATUS.NOT_CHECKED) : emptyAudit(absRoot, STATUS.BLOCKED, [{ code: 'dir-unreadable', skill: null, status: STATUS.BLOCKED, message: err.code || err.message }]);
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return emptyAudit(absRoot, STATUS.BLOCKED, [{ code: 'symlink-refused', skill: null, status: STATUS.BLOCKED, message: '.claude/skills must be a real directory' }]);
  const skillNames = fs.readdirSync(skillsDir, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'evals').map((e) => e.name).sort();
  const loaded = loadResultsForRepo(absRoot, skillsDir, skillNames);
  const [findings, evalMap] = [[...loaded.findings], new Map()];
  const skills = skillNames.map((name) => {
    const evDir = path.join(skillsDir, name, 'evals');
    const ev = evaluateSkillResult(name, loaded.entries.get(name) || null, { hasPositiveFile: fs.existsSync(path.join(evDir, 'positive.md')), hasNegativeFile: fs.existsSync(path.join(evDir, 'negative.md')) });
    evalMap.set(name, ev);
    if (ev.status === STATUS.BLOCKED) findings.push({ code: ev.code, skill: name, status: STATUS.BLOCKED, message: `${name}: ${ev.reasons.join('; ')}` });
    return ev;
  });
  const readmeRead = readBoundedUtf8(path.join(skillsDir, 'README.md'));
  const readmeRows = readmeRead.ok ? parseReadmeCheckStates(readmeRead.text) : [];
  if (!readmeRead.exists && skillNames.length) findings.push({ code: 'missing-readme', skill: null, status: STATUS.BLOCKED, message: '.claude/skills/README.md is missing' });
  else if (readmeRead.exists && !readmeRead.ok) findings.push({ code: readmeRead.code, skill: null, status: STATUS.BLOCKED, message: `.claude/skills/README.md: ${readmeRead.reason}` });
  const readmeCheck = verifyReadmeCheckStates(readmeRows, evalMap);
  findings.push(...readmeCheck.findings);
  const counts = { passed: 0, blocked: 0, notChecked: 0 };
  for (const s of skills) { if (s.status === STATUS.PASSED) counts.passed += 1; else if (s.status === STATUS.BLOCKED) counts.blocked += 1; else counts.notChecked += 1; }
  const overall = findings.length ? STATUS.BLOCKED : (skills.length === 0 || counts.notChecked > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);
  return { status: overall, repoRoot: absRoot, skillsDirExists: true, resultsPresent: loaded.sources.length > 0, resultsSources: loaded.sources, summary: { totalSkills: skills.length, passed: counts.passed, blocked: counts.blocked, notChecked: counts.notChecked, readmeRows: readmeRows.length, readmeCheckedClaims: readmeCheck.checkedClaims, readmeVerifiedClaims: readmeCheck.verifiedClaims, readmeUnverifiedClaims: readmeCheck.findings.filter((f) => f.code === 'unverified-readme-claim').length }, skills, readme: readmeRows, findings };
}

module.exports = { STATUS, isValidIsoDate, isValidModel, parseEvalResults, evaluateSkillResult, parseReadmeCheckStates, verifyReadmeCheckStates, auditSkillsEvalState };
