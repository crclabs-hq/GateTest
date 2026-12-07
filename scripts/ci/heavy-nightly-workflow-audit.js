'use strict';

const fs = require('fs');
const path = require('path');
const { stripShellLiterals, literalKindAt } = require('../../src/core/source-strip');
const { extractWorkflowTestReferences } = require('../../src/core/heavy-test-coverage-audit');

const HEAVY_PREFIX = 'tests/heavy/';
const HEAVY_GLOB = 'tests/heavy/*.test.js';
const NIGHTLY_FILENAME = 'heavy-nightly.yml';
const AWK_SHARD_RE = /\bawk\b[^\n|;&]*NR\s*%\s*(\d+)\s*==\s*(\d+)/;
const REQUIRE_PG_RE = /\bGATETEST_REQUIRE_PG\s*=\s*['"]?1['"]?(?=$|[\s;|&])/;
const UNEXPECTED_TRIGGERS = ['pull_request', 'pull_request_target', 'push', 'merge_group'];
const sortedUnique = (items) => Array.from(new Set(items)).sort();

function loadDefaultYamlParser() {
  try { const yaml = require('js-yaml'); return (text) => yaml.load(text); }
  catch { return null; } // error-ok — optional devDependency; callers report NOT CHECKED when absent
}

function normalizeHeavyFile(entry) {
  if (typeof entry !== 'string') return null;
  const cleaned = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.includes('..') || cleaned.includes('*') || !cleaned.endsWith('.test.js')) return null;
  if (cleaned.startsWith(HEAVY_PREFIX)) return cleaned.length > HEAVY_PREFIX.length ? cleaned : null;
  return `${HEAVY_PREFIX}${cleaned}`;
}

function stripShellLineComment(line) {
  if (!line.includes('#')) return line;
  const rawLines = [line];
  const maskedLines = [stripShellLiterals(line)];
  for (let i = line.indexOf('#'); i !== -1; i = line.indexOf('#', i + 1)) {
    const kind = literalKindAt(rawLines, maskedLines, 0, i);
    if (kind !== 'code' && kind !== 'string') return line.slice(0, i);
  }
  return line;
}

function splitUnquotedSegments(line) {
  const out = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) { cur += ch; if (ch === quote && line[i - 1] !== '\\') quote = null; }
    else if (ch === '\'' || ch === '"') { quote = ch; cur += ch; }
    else if ('|;&)'.includes(ch)) { if (cur.trim()) out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function tokenizeShellArgs(text) {
  const tokens = [];
  const re = /'([^']*)'|"([^"]*)"|(\S+)/g;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

function parseGrepVPatterns(line) {
  const patterns = [];
  for (const seg of splitUnquotedSegments(line)) {
    const tokens = tokenizeShellArgs(seg);
    const idx = tokens.findIndex((t) => t === 'grep' || t === 'egrep' || t === 'fgrep');
    if (idx === -1) continue;
    let invert = false;
    let extended = tokens[idx] === 'egrep';
    let fixed = tokens[idx] === 'fgrep';
    const found = [];
    for (let i = idx + 1; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (tok === '--') { if (i + 1 < tokens.length) found.push(tokens[i + 1]); break; }
      if (tok === '-e' || tok === '--regexp') { if (i + 1 < tokens.length) { found.push(tokens[i + 1]); i += 1; } continue; }
      if (tok.startsWith('-') && tok.length > 1) {
        if (tok.includes('v')) invert = true;
        if (tok.includes('E')) extended = true;
        if (tok.includes('F')) fixed = true;
        continue;
      }
      found.push(tok);
      break;
    }
    if (invert) for (const pattern of found) patterns.push({ pattern, extended, fixed });
  }
  return patterns;
}

function extractShardSpec(step, inheritedEnv = {}) {
  const cleaned = String(step?.run || '').split(/\r?\n/).map(stripShellLineComment).join('\n');
  const hasHeavyGlob = cleaned.includes(HEAVY_GLOB);
  const refs = extractWorkflowTestReferences([{ path: NIGHTLY_FILENAME, content: cleaned }]);
  const shardMatch = hasHeavyGlob ? AWK_SHARD_RE.exec(cleaned) : null;
  const exclusions = hasHeavyGlob
    ? cleaned.split('\n').filter((l) => l.includes(HEAVY_GLOB)).flatMap(parseGrepVPatterns)
    : [];
  const mergedEnv = { ...inheritedEnv, ...(step?.env && typeof step.env === 'object' ? step.env : {}) };
  return {
    name: typeof step?.name === 'string' && step.name.trim() ? step.name.trim() : '(unnamed step)',
    hasHeavyGlob,
    shard: shardMatch ? { modulus: Number(shardMatch[1]), remainder: Number(shardMatch[2]) } : null,
    exclusions,
    explicitTests: refs.explicitTests,
    hasRequirePg: String(mergedEnv.GATETEST_REQUIRE_PG ?? '') === '1' || REQUIRE_PG_RE.test(cleaned),
    hasIfAlways: typeof step?.if === 'string' && /\balways\s*\(\s*\)/.test(step.if),
  };
}

function matchesGrepExclusion(file, excl) {
  if (excl.fixed) return { matched: file.includes(excl.pattern), error: null };
  const branches = excl.extended ? excl.pattern.split('|') : [excl.pattern];
  for (const branch of branches) {
    const start = branch.startsWith('^');
    const end = branch.endsWith('$');
    const core = branch.slice(start ? 1 : 0, end ? -1 : branch.length);
    if (/[\\[*+?(){}]/.test(core)) {
      return { matched: false, error: `unsupported regex metacharacter in grep -v pattern ${JSON.stringify(branch)}` };
    }
    const hit = start && end ? file === core : (start ? file.startsWith(core) : (end ? file.endsWith(core) : file.includes(core)));
    if (hit) return { matched: true, error: null };
  }
  return { matched: false, error: null };
}

function checkTriggers(wf) {
  const on = wf.on !== undefined ? wf.on : wf[true];
  if (!on || typeof on !== 'object' || Array.isArray(on)) {
    return { missingTriggers: ['schedule', 'workflow_dispatch'], unexpectedTriggers: [] };
  }
  const missingTriggers = [];
  const schedules = Array.isArray(on.schedule) ? on.schedule : [];
  if (!schedules.some((s) => s && typeof s.cron === 'string' && s.cron.trim().length > 0)) missingTriggers.push('schedule');
  if (!Object.prototype.hasOwnProperty.call(on, 'workflow_dispatch')) missingTriggers.push('workflow_dispatch');
  const unexpectedTriggers = UNEXPECTED_TRIGGERS.filter((t) => Object.prototype.hasOwnProperty.call(on, t));
  return { missingTriggers, unexpectedTriggers };
}

function checkShardPartition(globSteps) {
  const errors = [];
  const sharded = globSteps.filter((s) => s.shard !== null);
  if (sharded.length === 0) return { complete: globSteps.length > 0, modulus: globSteps.length > 0 ? 1 : 0, remainders: [], errors };
  if (sharded.length !== globSteps.length) errors.push('mixed sharded and unsharded tests/heavy/*.test.js glob steps');
  const moduli = sortedUnique(sharded.map((s) => s.shard.modulus));
  if (moduli.length !== 1 || moduli[0] < 1) {
    errors.push(`inconsistent or invalid shard modulus: ${moduli.join(', ')}`);
    return { complete: false, modulus: moduli[0] || 0, remainders: sharded.map((s) => s.shard.remainder), errors };
  }
  const modulus = moduli[0];
  const counts = new Map();
  for (const s of sharded) {
    const r = s.shard.remainder;
    if (!Number.isInteger(r) || r < 0 || r >= modulus) errors.push(`step "${s.name}" has out-of-range shard remainder ${r} for modulus ${modulus}`);
    else counts.set(r, (counts.get(r) || 0) + 1);
  }
  for (let r = 0; r < modulus; r += 1) {
    const c = counts.get(r) || 0;
    if (c === 0) errors.push(`missing shard remainder ${r} of ${modulus}`);
    else if (c > 1) errors.push(`duplicate shard remainder ${r} of ${modulus} (${c} steps)`);
  }
  return { complete: errors.length === 0, modulus, remainders: Array.from(counts.keys()).sort((a, b) => a - b), errors };
}

function checkShardExclusions(globSteps, normalizedHeavy, explicitSet) {
  const keyOf = (e) => `${e.fixed ? 'F' : (e.extended ? 'E' : 'B')}:${e.pattern}`;
  const sigs = globSteps.map((s) => sortedUnique(s.exclusions.map(keyOf)).join('|'));
  const inconsistentShardExclusions = new Set(sigs).size > 1 ? ['glob shard steps do not share the same grep -v exclusion set'] : [];
  const uniqueExcl = new Map();
  for (const s of globSteps) for (const e of s.exclusions) uniqueExcl.set(keyOf(e), e);
  const patternErrors = [];
  const excludedFiles = [];
  for (const file of normalizedHeavy) {
    let excluded = false;
    for (const excl of uniqueExcl.values()) {
      const res = matchesGrepExclusion(file, excl);
      if (res.error) patternErrors.push(res.error);
      if (res.matched) { excluded = true; break; }
    }
    if (excluded) excludedFiles.push(file);
  }
  return {
    excludedFiles,
    uncompensatedExclusions: excludedFiles.filter((f) => !explicitSet.has(f)),
    inconsistentShardExclusions,
    patternErrors: sortedUnique(patternErrors),
  };
}

function emptyReport(status, reason) {
  return {
    status, reason, totalHeavyTests: 0, parseError: null,
    missingTriggers: [], unexpectedTriggers: [], shardPartition: { complete: false, modulus: 0, remainders: [] },
    shardPartitionErrors: [], inconsistentShardExclusions: [], excludedFromShards: [],
    uncompensatedExclusions: [], staleExplicitRefs: [], uncoveredFiles: [],
    missingRequirePgSteps: [], missingIfAlwaysSteps: [],
  };
}

function auditHeavyNightlyWorkflow(options) {
  if (!options || typeof options !== 'object') return emptyReport('NOT CHECKED', 'missing audit inputs');
  const { workflowText, heavyTestFiles, parseYaml } = options;
  if (typeof workflowText !== 'string' || !workflowText.trim()) return emptyReport('NOT CHECKED', 'missing workflowText');
  if (!Array.isArray(heavyTestFiles)) return emptyReport('NOT CHECKED', 'heavyTestFiles must be an array');
  const normalizedHeavy = sortedUnique(heavyTestFiles.map(normalizeHeavyFile).filter(Boolean));
  if (normalizedHeavy.length === 0) return emptyReport('NOT CHECKED', 'no heavy test files provided');
  const parser = typeof parseYaml === 'function' ? parseYaml : loadDefaultYamlParser();
  if (!parser) return emptyReport('NOT CHECKED', 'yaml parser (js-yaml) unavailable');

  let wf;
  try { wf = parser(workflowText); }
  catch (err) { return { ...emptyReport('BLOCKED', `invalid YAML: ${err.message}`), totalHeavyTests: normalizedHeavy.length, parseError: err.message }; }
  if (!wf || typeof wf !== 'object' || Array.isArray(wf)) {
    return { ...emptyReport('BLOCKED', 'workflow did not parse to an object'), totalHeavyTests: normalizedHeavy.length, parseError: 'not an object' };
  }

  const { missingTriggers, unexpectedTriggers } = checkTriggers(wf);
  const wfEnv = wf.env && typeof wf.env === 'object' ? wf.env : {};
  const specs = [];
  for (const job of wf.jobs && typeof wf.jobs === 'object' ? Object.values(wf.jobs) : []) {
    const jobEnv = { ...wfEnv, ...(job?.env && typeof job.env === 'object' ? job.env : {}) };
    for (const step of Array.isArray(job?.steps) ? job.steps : []) {
      const spec = extractShardSpec(step, jobEnv);
      if (spec.hasHeavyGlob || spec.explicitTests.length > 0) specs.push(spec);
    }
  }

  const globSteps = specs.filter((s) => s.hasHeavyGlob);
  const explicitTests = sortedUnique(specs.flatMap((s) => s.explicitTests));
  const heavySet = new Set(normalizedHeavy);
  const explicitSet = new Set(explicitTests.filter((f) => heavySet.has(f)));
  const staleExplicitRefs = explicitTests.filter((f) => !heavySet.has(f));
  const partition = checkShardPartition(globSteps);
  const excl = checkShardExclusions(globSteps, normalizedHeavy, explicitSet);
  const shardPartitionErrors = [...partition.errors, ...excl.patternErrors];
  const excludedSet = new Set(excl.excludedFiles);
  const uncoveredFiles = normalizedHeavy.filter((f) => !explicitSet.has(f) && !(partition.complete && !excludedSet.has(f)));
  const missingRequirePgSteps = specs.filter((s) => !s.hasRequirePg).map((s) => s.name);
  const missingIfAlwaysSteps = specs.filter((s) => !s.hasIfAlways).map((s) => s.name);

  const problems = [
    missingTriggers.length && `missing triggers: ${missingTriggers.join(', ')}`,
    unexpectedTriggers.length && `unexpected triggers: ${unexpectedTriggers.join(', ')}`,
    shardPartitionErrors.length && `shard partition: ${shardPartitionErrors.join('; ')}`,
    excl.inconsistentShardExclusions.length && excl.inconsistentShardExclusions.join('; '),
    excl.uncompensatedExclusions.length && `${excl.uncompensatedExclusions.length} uncompensated exclusion(s)`,
    staleExplicitRefs.length && `${staleExplicitRefs.length} stale explicit ref(s)`,
    uncoveredFiles.length && `${uncoveredFiles.length} uncovered heavy file(s)`,
    missingRequirePgSteps.length && `missing GATETEST_REQUIRE_PG=1 on: ${missingRequirePgSteps.join(', ')}`,
    missingIfAlwaysSteps.length && `missing if: always() on: ${missingIfAlwaysSteps.join(', ')}`,
  ].filter(Boolean);

  return {
    status: problems.length > 0 ? 'BLOCKED' : 'PASSED',
    reason: problems.length > 0 ? problems.join('; ') : null,
    totalHeavyTests: normalizedHeavy.length,
    parseError: null,
    missingTriggers,
    unexpectedTriggers,
    shardPartition: { complete: partition.complete, modulus: partition.modulus, remainders: partition.remainders },
    shardPartitionErrors,
    inconsistentShardExclusions: excl.inconsistentShardExclusions,
    excludedFromShards: excl.excludedFiles,
    uncompensatedExclusions: excl.uncompensatedExclusions,
    staleExplicitRefs,
    uncoveredFiles,
    missingRequirePgSteps,
    missingIfAlwaysSteps,
  };
}

function findHeavyNightlyPath(repoRoot, explicitPath) {
  if (typeof explicitPath === 'string' && explicitPath.trim()) {
    return path.isAbsolute(explicitPath) ? explicitPath : path.join(repoRoot, explicitPath);
  }
  const dirs = ['.gluecron', '.merjax', '.github']; // retired-ok: repository active workflow directory
  for (const d of dirs) {
    const abs = path.join(repoRoot, d, 'workflows', NIGHTLY_FILENAME);
    if (fs.existsSync(abs)) return abs;
  }
  return null;
}

function readHeavyTestFiles(repoRoot) {
  const heavyDir = path.join(repoRoot, 'tests', 'heavy');
  if (!fs.existsSync(heavyDir)) return null;
  const files = [];
  const walk = (dir, base) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || e.name === 'node_modules') continue;
      const rel = base ? `${base}/${e.name}` : e.name;
      if (e.isDirectory()) walk(path.join(dir, e.name), rel);
      else if (e.isFile() && e.name.endsWith('.test.js')) files.push(`${HEAVY_PREFIX}${rel}`);
    }
  };
  try { walk(heavyDir, ''); } catch { return null; } // error-ok — caller reports NOT CHECKED
  return sortedUnique(files);
}

function auditRepoHeavyNightlyWorkflow(repoRoot, options = {}) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim() || !fs.existsSync(repoRoot)) {
    return emptyReport('NOT CHECKED', 'repository root not found');
  }
  const heavyTestFiles = readHeavyTestFiles(repoRoot);
  if (!heavyTestFiles || heavyTestFiles.length === 0) return emptyReport('NOT CHECKED', 'tests/heavy directory missing or empty');
  const wfPath = findHeavyNightlyPath(repoRoot, options.workflowPath);
  if (!wfPath || !fs.existsSync(wfPath)) return emptyReport('NOT CHECKED', `${NIGHTLY_FILENAME} not found`);
  try {
    return auditHeavyNightlyWorkflow({ workflowText: fs.readFileSync(wfPath, 'utf8'), heavyTestFiles, parseYaml: options.parseYaml });
  } catch (err) {
    return emptyReport('NOT CHECKED', `failed reading ${NIGHTLY_FILENAME}: ${err.message}`);
  }
}

module.exports = { extractShardSpec, auditHeavyNightlyWorkflow, auditRepoHeavyNightlyWorkflow };
