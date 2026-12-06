'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_RUNS_PER_WORKFLOW_PER_DAY = 1;
const DEFAULT_MAX_TOTAL_RUNS_PER_DAY = 12;
const DEFAULT_WORKFLOWS_DIR = path.join('.merjax', 'workflows');
const LEGACY_WORKFLOWS_DIR = path.join('.gluecron', 'workflows'); // retired-ok: compatibility workflow directory fallback
const MONTH_DAYS = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DAYS_PER_YEAR = 365;
const EPSILON = 1e-9;

const notCheckedCron = (reason) => ({ ok: false, status: 'NOT CHECKED', reason });

function parseCronToken(part, min, max, explicitMax, normalizeDow) {
  if (!part) return { ok: false, reason: 'empty list entry in cron field' };
  const slashParts = part.split('/');
  if (slashParts.length > 2) return { ok: false, reason: `too many step slashes in "${part}"` };

  const [rangeText, stepText] = slashParts;
  let step = 1;
  if (stepText !== undefined) {
    if (!/^\d+$/.test(stepText) || Number(stepText) < 1) return { ok: false, reason: `invalid step "${stepText}"` };
    step = Number(stepText);
  }

  let start = min;
  let end = max;
  if (rangeText !== '*') {
    const dashParts = rangeText.split('-');
    if (dashParts.length > 2 || dashParts.some((s) => !/^\d+$/.test(s))) return { ok: false, reason: `invalid range "${rangeText}"` };
    start = Number(dashParts[0]);
    end = dashParts.length === 2 ? Number(dashParts[1]) : (stepText !== undefined ? Math.max(start, max) : start);
    if (start < min || end > explicitMax || start > end) return { ok: false, reason: `out-of-bounds range "${rangeText}" (allowed ${min}-${explicitMax})` };
  }

  const values = [];
  for (let v = start; v <= end; v += step) values.push(normalizeDow && v === 7 ? 0 : v);
  return { ok: true, values };
}

function parseCronField(field, min, max, options = {}) {
  const { explicitMax = max, normalizeDow = false } = options;
  if (typeof field !== 'string' || !field) return { ok: false, reason: 'empty cron field' };
  const set = new Set();
  for (const part of field.split(',')) {
    const parsed = parseCronToken(part, min, max, explicitMax, normalizeDow);
    if (!parsed.ok) return parsed;
    for (const v of parsed.values) set.add(v);
  }
  return set.size > 0 ? { ok: true, values: set } : { ok: false, reason: `cron field "${field}" matched no values` };
}

function computeCalendarDayFraction(domField, dowField, domSet, monthSet, dowSet) {
  const domWild = domField === '*';
  const dowWild = dowField === '*';
  const dowProb = dowWild ? 1 : dowSet.size / 7;
  let matchedDays = 0;

  for (const month of monthSet) {
    const daysInMonth = MONTH_DAYS[month - 1];
    if (domWild) { matchedDays += daysInMonth * dowProb; continue; }
    for (let day = 1; day <= daysInMonth; day += 1) {
      if (domSet.has(day)) matchedDays += 1;
      else if (!dowWild) matchedDays += dowProb;
    }
  }
  return matchedDays / DAYS_PER_YEAR;
}

function estimateCronRunsPerDay(cronExpr) {
  if (typeof cronExpr !== 'string' || !cronExpr.trim()) return notCheckedCron('cron expression must be a non-empty string');
  const trimmed = cronExpr.trim();
  const fields = trimmed.split(/\s+/);
  if (fields.length !== 5) return notCheckedCron(`expected 5 cron fields, got ${fields.length}`);

  const specs = [
    ['minute', fields[0], 0, 59, {}], ['hour', fields[1], 0, 23, {}],
    ['day-of-month', fields[2], 1, 31, {}], ['month', fields[3], 1, 12, {}],
    ['day-of-week', fields[4], 0, 6, { explicitMax: 7, normalizeDow: true }],
  ];
  const parsed = [];
  for (const [label, raw, lo, hi, opts] of specs) {
    const res = parseCronField(raw, lo, hi, opts);
    if (!res.ok) return notCheckedCron(`${label} field: ${res.reason}`);
    parsed.push(res.values);
  }

  const perActiveDay = parsed[0].size * parsed[1].size;
  if (fields[2] === '*' && fields[3] === '*') {
    const runsPerWeek = fields[4] === '*' ? perActiveDay * 7 : perActiveDay * parsed[4].size;
    return { ok: true, expression: trimmed, runsPerDay: runsPerWeek / 7, runsPerWeek };
  }
  const runsPerDay = perActiveDay * computeCalendarDayFraction(fields[2], fields[4], parsed[2], parsed[3], parsed[4]);
  return { ok: true, expression: trimmed, runsPerDay, runsPerWeek: runsPerDay * 7 };
}

function parseCronValue(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed || trimmed.startsWith('#')) return { expression: '', malformedReason: 'empty cron value' };
  const quote = trimmed[0];
  if (quote === '\'' || quote === '"') {
    const closeIdx = trimmed.indexOf(quote, 1);
    if (closeIdx === -1) return { expression: trimmed, malformedReason: 'unterminated quoted cron expression' };
    const trailing = trimmed.slice(closeIdx + 1).trim();
    if (trailing && !trailing.startsWith('#')) return { expression: trimmed, malformedReason: 'unexpected trailing tokens after quoted cron' };
    return { expression: trimmed.slice(1, closeIdx), malformedReason: null };
  }
  return { expression: trimmed.replace(/\s+#.*$/, '').trim(), malformedReason: null };
}

function extractWorkflowCronExpressions(yamlText) {
  if (typeof yamlText !== 'string') return [];
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n');
  const found = [];
  let blockIndent = null;
  let scheduleIndent = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = line.length - line.trimStart().length;
    if (blockIndent !== null && indent > blockIndent) continue;
    blockIndent = null;
    if (/^\s*#/.test(line)) continue;
    if (scheduleIndent !== null && indent <= scheduleIndent) scheduleIndent = null;
    if (/:\s*[|>][-+]?\s*(?:#.*)?$/.test(line)) { blockIndent = indent; continue; }
    if (/^\s*schedule\s*:\s*(?:#.*)?$/.test(line)) { scheduleIndent = indent; continue; }
    const match = /^\s*-\s+cron\s*:(.*)$/.exec(line) || (scheduleIndent !== null ? /^\s*cron\s*:(.*)$/.exec(line) : null);
    if (match) found.push({ line: i + 1, ...parseCronValue(match[1]) });
  }
  return found;
}

function auditSingleWorkflow(entry, allowSet, maxPerWorkflow) {
  const wfPath = String((entry && entry.path) || '').replace(/\\/g, '/');
  const allowlisted = allowSet.has(wfPath) || allowSet.has(path.basename(wfPath));
  if (!entry || typeof entry.content !== 'string') {
    const reason = (entry && entry.readError) || 'workflow content must be a string';
    return {
      record: { path: wfPath, schedules: [], runsPerDay: 0, runsPerWeek: 0, allowlisted, status: 'NOT CHECKED' },
      violations: [{ code: 'unreadable-workflow', workflow: wfPath, reason, message: `${wfPath}: ${reason}` }],
      blocked: false, notChecked: true,
    };
  }

  const schedules = [];
  const violations = [];
  let [runsPerDay, runsPerWeek, notChecked] = [0, 0, false];

  for (const item of extractWorkflowCronExpressions(entry.content)) {
    const est = item.malformedReason ? notCheckedCron(item.malformedReason) : estimateCronRunsPerDay(item.expression);
    if (!est.ok) {
      notChecked = true;
      schedules.push({ line: item.line, expression: item.expression, ok: false, status: 'NOT CHECKED', reason: est.reason });
      violations.push({ code: 'malformed-cron', workflow: wfPath, line: item.line, expression: item.expression, reason: est.reason, message: `${wfPath}:${item.line} malformed cron "${item.expression}": ${est.reason}` });
      continue;
    }
    runsPerDay += est.runsPerDay;
    runsPerWeek += est.runsPerWeek;
    schedules.push({ line: item.line, expression: est.expression, ok: true, runsPerDay: est.runsPerDay, runsPerWeek: est.runsPerWeek });
  }

  const blocked = !allowlisted && runsPerDay > maxPerWorkflow + EPSILON;
  if (blocked) {
    violations.push({ code: 'workflow-exceeds-daily-cap', workflow: wfPath, runsPerDay, limit: maxPerWorkflow, message: `${wfPath} schedules ${runsPerDay.toFixed(2)} runs/day (max ${maxPerWorkflow}/day)` });
  }
  const status = blocked ? 'BLOCKED' : (notChecked ? 'NOT CHECKED' : 'PASSED');
  return { record: { path: wfPath, schedules, runsPerDay, runsPerWeek, allowlisted, status }, violations, blocked, notChecked };
}

function auditScheduledWorkflowDiet(workflows, options = {}) {
  const {
    maxRunsPerWorkflowPerDay = DEFAULT_MAX_RUNS_PER_WORKFLOW_PER_DAY,
    maxTotalRunsPerDay = DEFAULT_MAX_TOTAL_RUNS_PER_DAY,
    allowHighFreqWorkflows = [],
  } = options || {};

  if (!Array.isArray(workflows) || !Array.isArray(allowHighFreqWorkflows)
    || !Number.isFinite(maxRunsPerWorkflowPerDay) || maxRunsPerWorkflowPerDay < 0
    || !Number.isFinite(maxTotalRunsPerDay) || maxTotalRunsPerDay < 0) {
    const reason = 'invalid workflow list or diet threshold options';
    return { status: 'NOT CHECKED', reason, totalRunsPerDay: 0, totalRunsPerWeek: 0, workflows: [], violations: [{ code: 'invalid-input', reason, message: reason }] };
  }

  const allowSet = new Set(allowHighFreqWorkflows.map((item) => String(item).replace(/\\/g, '/')));
  const results = [];
  const violations = [];
  let [totalRunsPerDay, totalRunsPerWeek, anyBlocked, anyNotChecked] = [0, 0, false, false];

  for (const entry of workflows) {
    const audited = auditSingleWorkflow(entry, allowSet, maxRunsPerWorkflowPerDay);
    results.push(audited.record);
    violations.push(...audited.violations);
    totalRunsPerDay += audited.record.runsPerDay;
    totalRunsPerWeek += audited.record.runsPerWeek;
    anyBlocked = anyBlocked || audited.blocked;
    anyNotChecked = anyNotChecked || audited.notChecked;
  }

  if (totalRunsPerDay > maxTotalRunsPerDay + EPSILON) {
    anyBlocked = true;
    violations.push({ code: 'total-exceeds-daily-cap', totalRunsPerDay, limit: maxTotalRunsPerDay, message: `Total scheduled runs ${totalRunsPerDay.toFixed(2)}/day exceeds repo budget ${maxTotalRunsPerDay}/day` });
  }

  const status = anyBlocked ? 'BLOCKED' : (anyNotChecked ? 'NOT CHECKED' : 'PASSED');
  return {
    status, totalRunsPerDay, totalRunsPerWeek,
    limits: { maxRunsPerWorkflowPerDay, maxTotalRunsPerDay, allowHighFreqWorkflows: [...allowSet] },
    workflows: results, violations,
  };
}

function hasWorkflowYaml(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).some(
      (d) => (d.isFile() || d.isSymbolicLink()) && /\.ya?ml$/i.test(d.name),
    );
  } catch {
    return false;
  }
}

function auditRepoScheduledDiet(repoRoot, options = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const defaultDir = hasWorkflowYaml(path.join(root, DEFAULT_WORKFLOWS_DIR)) ? DEFAULT_WORKFLOWS_DIR : LEGACY_WORKFLOWS_DIR;
  const workflowsDir = path.resolve(root, (options && options.workflowsDir) || defaultDir);
  const notCheckedRepo = (code, reason) => ({
    status: 'NOT CHECKED', reason, repoRoot: root, workflowsDir,
    totalRunsPerDay: 0, totalRunsPerWeek: 0, workflows: [], violations: [{ code, reason, message: reason }],
  });

  let dirEntries;
  try { dirEntries = fs.readdirSync(workflowsDir, { withFileTypes: true }); }
  catch (err) { return notCheckedRepo('workflows-dir-unreadable', `unable to read workflows directory "${workflowsDir}": ${err.message}`); }

  const yamlFiles = dirEntries.filter((d) => (d.isFile() || d.isSymbolicLink()) && /\.ya?ml$/i.test(d.name)).map((d) => d.name).sort();
  if (yamlFiles.length === 0) return notCheckedRepo('no-workflows-found', `no workflow YAML files found in "${workflowsDir}"`);

  const loaded = yamlFiles.map((name) => {
    const fullPath = path.join(workflowsDir, name);
    const relPath = path.relative(root, fullPath).replace(/\\/g, '/');
    try { return { path: relPath, content: fs.readFileSync(fullPath, 'utf8') }; }
    catch (err) { return { path: relPath, content: null, readError: `unable to read workflow: ${err.message}` }; }
  });
  return { repoRoot: root, workflowsDir, ...auditScheduledWorkflowDiet(loaded, options) };
}

module.exports = {
  DEFAULT_MAX_RUNS_PER_WORKFLOW_PER_DAY, DEFAULT_MAX_TOTAL_RUNS_PER_DAY, DEFAULT_WORKFLOWS_DIR,
  estimateCronRunsPerDay, extractWorkflowCronExpressions, auditScheduledWorkflowDiet, auditRepoScheduledDiet,
};
