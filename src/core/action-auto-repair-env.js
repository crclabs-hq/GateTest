'use strict';

/**
 * Composite Action auto-repair env contract and YAML wiring verifier (GT-F.1).
 *
 * - `resolveAutoRepairActionEnv(envMap)`: resolves and validates WORKFLOW_RUN_ID,
 *   FAILED_JOB, REPOSITORY, and HEAD_SHA strictly from an injected map (never
 *   reading ambient environment globals). Missing context -> `NOT CHECKED`; invalid/unsafe -> `BLOCKED`.
 * - `auditCompositeActionAutoRepairWiring(actionYamlText)`: parses a composite
 *   `action.yml` via `./ast-ci-yaml` helpers and verifies every auto-repair step
 *   explicitly wires required env vars in `env:` and avoids direct unsafe
 *   `${{ github.event.* }}` / `${{ github.head_ref }}` shell interpolation.
 */

const { stripYamlComment, parseFlowMap } = require('./ast-ci-yaml');

const RUN_ID_NUMERIC_RE = /^[1-9][0-9]{0,19}$/;
const RUN_ID_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const JOB_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;
const AUTO_REPAIR_NAME_RE = /auto[-_\s]?repair|ci[-_\s]?fix/i;
const AUTO_REPAIR_CMD_RE = /\b(?:ci-fix|ai-ci-fixer(?:\.js)?)\b/;
const UNSAFE_EXPR_RE = /\$\{\{\s*([^}]*?\b(?:github\.event\.[A-Za-z0-9_.-]+|github\.head_ref)\b[^}]*?)\s*\}\}/g;

const REQUIRED_STEP_ENV_SPECS = Object.freeze([
  Object.freeze({ canonical: 'WORKFLOW_RUN_ID', aliases: Object.freeze(['WORKFLOW_RUN_ID']) }),
  Object.freeze({ canonical: 'FAILED_JOB', aliases: Object.freeze(['FAILED_JOB']) }),
  Object.freeze({ canonical: 'GITHUB_REPOSITORY', aliases: Object.freeze(['GITHUB_REPOSITORY', 'MERJAX_REPOSITORY']) }),
  Object.freeze({ canonical: 'HEAD_SHA', aliases: Object.freeze(['HEAD_SHA', 'GITHUB_SHA', 'MERJAX_SHA']) }),
]);

const ENV_FIELD_SPECS = Object.freeze([
  Object.freeze({ name: 'WORKFLOW_RUN_ID', keys: Object.freeze(['WORKFLOW_RUN_ID', 'GITHUB_RUN_ID', 'MERJAX_RUN_ID']), validate: (v) => RUN_ID_NUMERIC_RE.test(v) || RUN_ID_UUID_RE.test(v), hint: 'must be a positive integer or UUID without shell metacharacters' }),
  Object.freeze({ name: 'FAILED_JOB', keys: Object.freeze(['FAILED_JOB', 'GITHUB_JOB']), validate: (v) => JOB_NAME_RE.test(v), hint: 'must be a safe job identifier without shell metacharacters' }),
  Object.freeze({ name: 'REPOSITORY', keys: Object.freeze(['GITHUB_REPOSITORY', 'MERJAX_REPOSITORY', 'REPOSITORY']), validate: (v) => REPO_SLUG_RE.test(v) && !v.includes('..'), hint: 'must be a valid owner/repo slug' }),
  Object.freeze({ name: 'HEAD_SHA', keys: Object.freeze(['HEAD_SHA', 'GITHUB_SHA', 'MERJAX_SHA']), validate: (v) => GIT_SHA_RE.test(v), hint: 'must be a 7-64 character hexadecimal commit SHA' }),
]);

const indentOf = (line) => line.length - line.trimStart().length;

function unquote(raw) {
  const t = String(raw == null ? '' : raw).trim();
  const quoted = t.length >= 2 && ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'"));
  return quoted ? t.slice(1, -1) : t;
}

function readFirstNonEmpty(source, keys) {
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) continue;
    const raw = source[key];
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const trimmed = String(raw).trim();
    if (trimmed.length > 0) return { value: trimmed, sourceKey: key };
  }
  return { value: '', sourceKey: null };
}

function resolveAutoRepairActionEnv(envMap = {}) {
  const source = envMap && typeof envMap === 'object' ? envMap : {};
  const env = {};
  const sources = {};
  const missingVars = [];
  const invalidVars = [];
  const invalidDetails = [];

  for (const spec of ENV_FIELD_SPECS) {
    const found = readFirstNonEmpty(source, spec.keys);
    if (!found.value) { missingVars.push(spec.name); continue; }
    if (!spec.validate(found.value)) {
      invalidVars.push(spec.name);
      invalidDetails.push(`${spec.name} (${spec.hint})`);
      continue;
    }
    env[spec.name] = found.value;
    sources[spec.name] = found.sourceKey;
  }

  if (invalidVars.length > 0) {
    return { ok: false, status: 'BLOCKED', missingVars, invalidVars, env: null, reason: `Invalid auto-repair context: ${invalidDetails.join('; ')}` };
  }
  if (missingVars.length > 0) {
    return { ok: false, status: 'NOT CHECKED', missingVars, invalidVars: [], env: null, reason: `Missing required auto-repair context: ${missingVars.join(', ')}` };
  }
  return { ok: true, status: 'PASSED', missingVars: [], invalidVars: [], env, sources, reason: null };
}

function collectRunLines(lines, startIdx, keyIndent, inlineValue) {
  const trimmed = inlineValue.trim();
  if (!/^[|>][+-]?\d*$/.test(trimmed)) {
    return { runLines: [{ line: startIdx + 1, text: unquote(trimmed) }], endIdx: startIdx };
  }
  const runLines = [];
  let endIdx = startIdx;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const raw = lines[j];
    if (!raw.trim()) { endIdx = j; continue; }
    if (indentOf(raw) <= keyIndent) break;
    runLines.push({ line: j + 1, text: raw });
    endIdx = j;
  }
  return { runLines, endIdx };
}

function parseStepEnvMap(lines, startIdx, keyIndent, inlineValue) {
  const map = new Map();
  let val = inlineValue.trim();
  if (val.startsWith('{')) {
    let idx = startIdx;
    while (!val.endsWith('}') && idx + 1 < lines.length) {
      idx += 1;
      val += ' ' + stripYamlComment(lines[idx]).trim();
    }
    for (const [k, v] of parseFlowMap(val)) map.set(k, { value: unquote(v), line: startIdx + 1 });
    return { map, endIdx: idx };
  }
  let endIdx = startIdx;
  let childIndent = -1;
  for (let j = startIdx + 1; j < lines.length; j += 1) {
    const clean = stripYamlComment(lines[j]);
    if (!clean.trim()) continue;
    const ind = indentOf(clean);
    if (ind <= keyIndent) break;
    if (childIndent < 0) childIndent = ind;
    if (ind !== childIndent) continue;
    const kv = /^["']?([A-Za-z_][A-Za-z0-9_]*)["']?\s*:\s*(.*)$/.exec(clean.trim());
    if (kv) map.set(kv[1], { value: unquote(kv[2]), line: j + 1 });
    endIdx = j;
  }
  return { map, endIdx };
}

function parseSingleStep(lines, span, itemIndent) {
  const step = { startLine: span.start + 1, name: null, id: null, env: new Map(), runLines: [] };
  let keyIndent = -1;
  for (let i = span.start; i < span.end; i += 1) {
    const clean = stripYamlComment(lines[i]);
    if (!clean.trim()) continue;
    const isFirst = i === span.start;
    const normalized = isFirst ? clean.replace(/^(\s*)-\s*/, (_, sp) => sp + '  ') : clean;
    if (!normalized.trim()) continue;
    const ind = indentOf(normalized);
    if (keyIndent < 0) keyIndent = Math.max(ind, itemIndent + 2);
    if (!isFirst && ind !== keyIndent) continue;
    const kv = /^["']?([A-Za-z0-9_-]+)["']?\s*:\s*(.*)$/.exec(normalized.trim());
    if (!kv) continue;
    const [, key, val] = kv;
    if (key === 'name') step.name = unquote(val);
    else if (key === 'id') step.id = unquote(val);
    else if (key === 'env') { const p = parseStepEnvMap(lines, i, ind, val); step.env = p.map; i = p.endIdx; }
    else if (key === 'run') { const c = collectRunLines(lines, i, ind, val); step.runLines = c.runLines; i = c.endIdx; }
  }
  return step;
}

function parseCompositeSteps(lines) {
  const runsAt = lines.findIndex((l) => /^runs\s*:\s*(?:#.*)?$/.test(stripYamlComment(l)));
  if (runsAt < 0) return { isComposite: false, steps: [] };
  let runsEnd = lines.length;
  for (let i = runsAt + 1; i < lines.length; i += 1) {
    const clean = stripYamlComment(lines[i]);
    if (clean.trim() && indentOf(clean) === 0) { runsEnd = i; break; }
  }
  let runsChildIndent = -1;
  let isComposite = false;
  let stepsAt = -1;
  for (let i = runsAt + 1; i < runsEnd; i += 1) {
    const clean = stripYamlComment(lines[i]);
    if (!clean.trim()) continue;
    const ind = indentOf(clean);
    if (runsChildIndent < 0) runsChildIndent = ind;
    if (ind !== runsChildIndent) continue;
    const usingMatch = /^\s*using\s*:\s*(.+)$/.exec(clean);
    if (usingMatch && unquote(usingMatch[1]).toLowerCase() === 'composite') isComposite = true;
    if (/^\s*steps\s*:\s*$/.test(clean)) stepsAt = i;
  }
  if (!isComposite || stepsAt < 0) return { isComposite, steps: [] };
  let itemIndent = -1;
  const spans = [];
  for (let i = stepsAt + 1; i < runsEnd; i += 1) {
    const clean = stripYamlComment(lines[i]);
    if (!clean.trim()) continue;
    const ind = indentOf(clean);
    if (ind <= runsChildIndent) break;
    if (itemIndent < 0) itemIndent = ind;
    if (ind === itemIndent && /^-\s*/.test(clean.trim())) spans.push({ start: i, end: runsEnd });
  }
  for (let k = 0; k + 1 < spans.length; k += 1) spans[k].end = spans[k + 1].start;
  return { isComposite: true, steps: spans.map((sp) => parseSingleStep(lines, sp, itemIndent)) };
}

function isAutoRepairStep(step) {
  if (step.name && AUTO_REPAIR_NAME_RE.test(step.name)) return true;
  if (step.id && AUTO_REPAIR_NAME_RE.test(step.id)) return true;
  return step.runLines.some((entry) => !/^\s*#/.test(entry.text) && AUTO_REPAIR_CMD_RE.test(entry.text));
}

function findUnsafeInterpolations(step) {
  const hits = [];
  const stepName = step.name || step.id || `step@${step.startLine}`;
  for (const entry of step.runLines) {
    if (/^\s*#/.test(entry.text)) continue;
    for (const m of entry.text.matchAll(UNSAFE_EXPR_RE)) hits.push({ stepName, line: entry.line, expression: m[0] });
  }
  return hits;
}

function auditCompositeActionAutoRepairWiring(actionYamlText) {
  const notChecked = (reason) => ({ status: 'NOT CHECKED', hasAutoRepairStep: false, wiredEnvVars: [], missingEnvVars: [], unsafeInterpolations: [], reason });
  if (typeof actionYamlText !== 'string' || !actionYamlText.trim()) return notChecked('empty or non-string action.yml input');
  const parsed = parseCompositeSteps(actionYamlText.split(/\r?\n/));
  if (!parsed.isComposite) return notChecked('not a composite action (missing runs.using: composite)');
  const repairSteps = parsed.steps.filter(isAutoRepairStep);
  if (repairSteps.length === 0) return notChecked('no auto-repair step found in composite action');

  const wiredSet = new Set();
  const missingSet = new Set();
  const unsafeInterpolations = [];
  for (const step of repairSteps) {
    for (const [key, meta] of step.env.entries()) {
      if (meta && meta.value) wiredSet.add(key);
    }
    for (const spec of REQUIRED_STEP_ENV_SPECS) {
      if (!spec.aliases.some((alias) => Boolean(step.env.get(alias) && step.env.get(alias).value))) {
        missingSet.add(spec.canonical);
      }
    }
    unsafeInterpolations.push(...findUnsafeInterpolations(step));
  }

  const wiredEnvVars = [...wiredSet];
  const missingEnvVars = [...missingSet];
  const blocked = missingEnvVars.length > 0 || unsafeInterpolations.length > 0;
  const reasons = [];
  if (missingEnvVars.length > 0) reasons.push(`missing env wiring: ${missingEnvVars.join(', ')}`);
  if (unsafeInterpolations.length > 0) reasons.push(`unsafe shell interpolation(s): ${unsafeInterpolations.length}`);
  return { status: blocked ? 'BLOCKED' : 'PASSED', hasAutoRepairStep: true, wiredEnvVars, missingEnvVars, unsafeInterpolations, reason: blocked ? reasons.join('; ') : null };
}

module.exports = { REQUIRED_STEP_ENV_SPECS, resolveAutoRepairActionEnv, auditCompositeActionAutoRepairWiring };
