#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { UI_TASTE_RULES, checkUiFile, checkUiDirectory } = require('../../src/core/ui-taste-rules');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_TARGET = 'website/app/components';
const DEFAULT_BASELINE_PATH = 'docs/design/ui-taste-baseline.json';
const MAX_BASELINE_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const KNOWN_RULE_IDS = new Set(UI_TASTE_RULES.map((r) => r.id));
const BOOLEAN_FLAGS = new Set(['--json', '--ratchet', '--help', '-h']);
const VALUE_FLAGS = new Set(['--baseline', '--target']);

const emptyByRule = () => Object.fromEntries(UI_TASTE_RULES.map((r) => [r.id, 0]));
const toRel = (root, p) => (path.relative(root, p) || path.basename(p)).split(path.sep).join('/');
const isNonNegInt = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0;
const isPlainObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function parseArgs(argv) {
  const opts = {
    target: null,
    explicitTarget: false,
    baseline: null,
    ratchet: false,
    json: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1 && arg.startsWith('-')) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (BOOLEAN_FLAGS.has(flag)) throw new Error(`Flag ${flag} does not accept a value`);
      if (!VALUE_FLAGS.has(flag)) throw new Error(`Unknown flag: ${arg}`);
      if (!val || val.includes('\0')) throw new Error(`Missing or invalid value for ${flag}`);
      if (flag === '--baseline') { opts.baseline = val; opts.ratchet = true; }
      else if (flag === '--target') { opts.target = val; opts.explicitTarget = true; }
      continue;
    }
    if (arg === '--json') opts.json = true;
    else if (arg === '--ratchet') opts.ratchet = true;
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else if (VALUE_FLAGS.has(arg)) {
      const val = argv[i + 1];
      if (!val || val.startsWith('-') || val.includes('\0')) throw new Error(`Missing value for ${arg}`);
      i += 1;
      if (arg === '--baseline') { opts.baseline = val; opts.ratchet = true; }
      else if (arg === '--target') { opts.target = val; opts.explicitTarget = true; }
    } else if (arg.startsWith('-')) throw new Error(`Unknown flag: ${arg}`);
    else {
      if (arg.includes('\0')) throw new Error('Invalid target path');
      opts.target = arg;
      opts.explicitTarget = true;
    }
  }
  if (opts.ratchet && !opts.baseline) opts.baseline = DEFAULT_BASELINE_PATH;
  if (!opts.explicitTarget && !opts.ratchet) opts.target = DEFAULT_TARGET;
  return opts;
}

function readRegularUtf8(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT') return { ok: false, reason: 'baseline_not_found', message: `Baseline file not found: ${filePath}` };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, reason: 'baseline_symlink_refused', message: `Baseline symlink refused: ${filePath}` };
    return { ok: false, reason: code || 'baseline_unreadable', message: `Baseline unreadable: ${filePath}` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'baseline_not_regular_file', message: `Baseline is not a regular file: ${filePath}` };
    if (st.size > MAX_BASELINE_BYTES) return { ok: false, reason: 'baseline_too_large', message: `Baseline exceeds ${MAX_BASELINE_BYTES} bytes` };
    const text = fs.readFileSync(fd, 'utf8');
    return { ok: true, text };
  } catch (err) {
    return { ok: false, reason: (err && err.code) || 'baseline_unreadable', message: `Baseline read failed: ${(err && err.message) || 'unknown error'}` };
  } finally {
    fs.closeSync(fd);
  }
}

function validateBaselineSchema(data) {
  const errors = [];
  if (!isPlainObject(data)) return { ok: false, errors: ['Baseline root must be a JSON object'] };
  if (data.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (data.ratchetPolicy !== 'downward-only') errors.push('ratchetPolicy must be "downward-only"');
  if (typeof data.target !== 'string' || !data.target.trim() || data.target.includes('\0')) errors.push('target must be a non-empty string');
  if (!isNonNegInt(data.maxTotalFindings)) errors.push('maxTotalFindings must be a non-negative integer');
  if (!isNonNegInt(data.maxFilesBlocked)) errors.push('maxFilesBlocked must be a non-negative integer');
  if (!isPlainObject(data.maxByRule)) {
    errors.push('maxByRule must be an object');
  } else {
    let ruleSum = 0;
    for (const ruleId of KNOWN_RULE_IDS) {
      if (!isNonNegInt(data.maxByRule[ruleId])) errors.push(`maxByRule["${ruleId}"] must be a non-negative integer`);
      else ruleSum += data.maxByRule[ruleId];
    }
    for (const key of Object.keys(data.maxByRule)) {
      if (!KNOWN_RULE_IDS.has(key)) errors.push(`maxByRule contains unknown rule "${key}"`);
    }
    if (isNonNegInt(data.maxTotalFindings) && ruleSum !== data.maxTotalFindings) {
      errors.push(`sum(maxByRule) (${ruleSum}) must equal maxTotalFindings (${data.maxTotalFindings})`);
    }
  }
  if (!isPlainObject(data.maxByFile)) {
    errors.push('maxByFile must be an object');
  } else {
    const fileRuleSums = emptyByRule();
    const fileEntries = Object.entries(data.maxByFile);
    if (isNonNegInt(data.maxFilesBlocked) && fileEntries.length !== data.maxFilesBlocked) {
      errors.push(`maxByFile entry count (${fileEntries.length}) must equal maxFilesBlocked (${data.maxFilesBlocked})`);
    }
    for (const [relFile, ruleCounts] of fileEntries) {
      if (!relFile || relFile.startsWith('/') || relFile.includes('\\') || relFile.split('/').includes('..')) {
        errors.push(`maxByFile key "${relFile}" must be a clean relative POSIX path`);
        continue;
      }
      if (!isPlainObject(ruleCounts) || Object.keys(ruleCounts).length === 0) {
        errors.push(`maxByFile["${relFile}"] must be a non-empty rule count map`);
        continue;
      }
      for (const [ruleId, count] of Object.entries(ruleCounts)) {
        if (!KNOWN_RULE_IDS.has(ruleId)) errors.push(`maxByFile["${relFile}"] contains unknown rule "${ruleId}"`);
        else if (!isNonNegInt(count) || count === 0) errors.push(`maxByFile["${relFile}"]["${ruleId}"] must be a positive integer`);
        else fileRuleSums[ruleId] += count;
      }
    }
    if (isPlainObject(data.maxByRule)) {
      for (const ruleId of KNOWN_RULE_IDS) {
        if (isNonNegInt(data.maxByRule[ruleId]) && fileRuleSums[ruleId] !== data.maxByRule[ruleId]) {
          errors.push(`sum(maxByFile[*]["${ruleId}"]) (${fileRuleSums[ruleId]}) must equal maxByRule["${ruleId}"] (${data.maxByRule[ruleId]})`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

function loadBaseline(baselineArg, cwd = process.cwd()) {
  const resolved = path.resolve(cwd, baselineArg);
  const read = readRegularUtf8(resolved);
  if (!read.ok) return { ok: false, path: baselineArg, reason: read.reason, errors: [read.message] };
  let parsed;
  try {
    parsed = JSON.parse(read.text);
  } catch (err) {
    return { ok: false, path: baselineArg, reason: 'invalid_baseline_json', errors: [`Malformed JSON: ${err.message}`] };
  }
  const check = validateBaselineSchema(parsed);
  if (!check.ok) return { ok: false, path: baselineArg, reason: 'invalid_baseline_schema', errors: check.errors };
  return { ok: true, path: baselineArg, resolvedPath: resolved, baseline: parsed };
}

function runCheck(targetArg, cwd = process.cwd()) {
  const resolved = path.resolve(cwd, targetArg);
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (err) {
    return {
      status: 'not_checked', checked: false, reason: err && err.code ? err.code : 'unreadable_target', target: targetArg,
      summary: { filesScanned: 0, passed: 0, blocked: 0, notChecked: 1, totalFindings: 0, byRule: emptyByRule() }, findings: [],
    };
  }
  if (stat.isFile()) {
    const byRule = emptyByRule();
    const res = checkUiFile(resolved);
    for (const f of res.findings) byRule[f.ruleId] = (byRule[f.ruleId] || 0) + 1;
    return {
      status: res.status, checked: res.checked, reason: res.reason || null, target: targetArg,
      summary: {
        filesScanned: 1, passed: res.status === 'passed' ? 1 : 0, blocked: res.status === 'blocked' ? 1 : 0,
        notChecked: res.status === 'not_checked' ? 1 : 0, totalFindings: res.findings.length, byRule,
      },
      findings: res.findings.map((f) => ({ file: path.basename(resolved), ...f })),
    };
  }
  const dir = checkUiDirectory(resolved);
  const findings = dir.results.flatMap((r) => r.findings.map((f) => ({ file: toRel(resolved, r.filePath), ...f })));
  return { status: dir.status, checked: dir.checked, reason: dir.reason || null, target: targetArg, summary: dir.summary, findings };
}

function evaluateRatchet(report, baseline, baselinePath) {
  const actualByFile = new Map();
  for (const f of report.findings) {
    if (!actualByFile.has(f.file)) actualByFile.set(f.file, {});
    const map = actualByFile.get(f.file);
    map[f.ruleId] = (map[f.ruleId] || 0) + 1;
  }
  const regressions = [];
  for (const [file, counts] of [...actualByFile.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const allowedMap = baseline.maxByFile[file] || {};
    for (const [ruleId, actual] of Object.entries(counts).sort(([a], [b]) => a.localeCompare(b))) {
      const ceiling = allowedMap[ruleId] || 0;
      if (actual > ceiling) {
        regressions.push({ kind: 'file_rule_regression', file, ruleId, actual, ceiling, delta: actual - ceiling });
      }
    }
  }
  const shrinkableByRule = {};
  for (const ruleId of KNOWN_RULE_IDS) {
    const actual = report.summary.byRule[ruleId] || 0;
    const ceiling = baseline.maxByRule[ruleId];
    if (actual > ceiling) regressions.push({ kind: 'rule_regression', ruleId, actual, ceiling, delta: actual - ceiling });
    else if (actual < ceiling) shrinkableByRule[ruleId] = ceiling - actual;
  }
  if (report.summary.blocked > baseline.maxFilesBlocked) {
    regressions.push({
      kind: 'files_blocked_regression',
      actual: report.summary.blocked,
      ceiling: baseline.maxFilesBlocked,
      delta: report.summary.blocked - baseline.maxFilesBlocked,
    });
  }
  if (report.summary.totalFindings > baseline.maxTotalFindings) {
    regressions.push({
      kind: 'total_regression',
      actual: report.summary.totalFindings,
      ceiling: baseline.maxTotalFindings,
      delta: report.summary.totalFindings - baseline.maxTotalFindings,
    });
  }
  const hasNotChecked = report.status === 'not_checked' || report.summary.notChecked > 0;
  const status = hasNotChecked ? 'not_checked' : (regressions.length > 0 ? 'blocked' : 'passed');
  const headroomTotal = Math.max(0, baseline.maxTotalFindings - report.summary.totalFindings);
  return {
    ...report,
    mode: 'ratchet',
    status,
    reason: hasNotChecked ? (report.reason || 'unparsed_files_present') : (regressions.length > 0 ? 'ratchet_regression' : null),
    ratchet: {
      baselinePath,
      policy: baseline.ratchetPolicy,
      ceilingTotal: baseline.maxTotalFindings,
      actualTotal: report.summary.totalFindings,
      ceilingFilesBlocked: baseline.maxFilesBlocked,
      actualFilesBlocked: report.summary.blocked,
      headroomTotal,
      shrinkableByRule,
      regressions,
    },
  };
}

function runCheckWithOptions(opts, cwd = process.cwd()) {
  if (!opts.ratchet) {
    const report = runCheck(opts.target || DEFAULT_TARGET, cwd);
    return { ...report, mode: 'strict' };
  }
  const loaded = loadBaseline(opts.baseline || DEFAULT_BASELINE_PATH, cwd);
  if (!loaded.ok) {
    return {
      mode: 'ratchet',
      status: 'not_checked',
      checked: false,
      reason: loaded.reason,
      target: opts.target || null,
      summary: { filesScanned: 0, passed: 0, blocked: 0, notChecked: 1, totalFindings: 0, byRule: emptyByRule() },
      findings: [],
      ratchet: { baselinePath: loaded.path, errors: loaded.errors, regressions: [] },
    };
  }
  const targetArg = opts.explicitTarget ? opts.target : loaded.baseline.target;
  const baseReport = runCheck(targetArg, cwd);
  return evaluateRatchet(baseReport, loaded.baseline, loaded.path);
}

function formatText(report) {
  const tag = report.status === 'passed' ? 'PASS' : (report.status === 'blocked' ? 'BLOCKED' : 'NOT CHECKED');
  const s = report.summary;
  if (report.mode === 'ratchet' && report.ratchet) {
    const r = report.ratchet;
    if (Array.isArray(r.errors) && r.errors.length > 0) {
      return [`[${tag}] ui-taste-check (ratchet) baseline=${r.baselinePath} reason=${report.reason}`, ...r.errors.map((e) => `  - ${e}`), ''].join('\n');
    }
    const lines = [
      `[${tag}] ui-taste-check (ratchet) target=${report.target} files=${s.filesScanned} clean=${s.passed} baseline_debt=${s.blocked} not_checked=${s.notChecked} findings=${r.actualTotal}/${r.ceilingTotal} regressions=${r.regressions.length}`,
    ];
    if (report.reason) lines.push(`reason: ${report.reason}`);
    if (r.headroomTotal > 0) lines.push(`ratchet-headroom: ${r.headroomTotal} fewer finding(s) than baseline (${r.baselinePath} can be tightened)`);
    for (const reg of r.regressions.slice(0, 25)) {
      const loc = reg.file ? `${reg.file} [${reg.ruleId}]` : (reg.ruleId || reg.kind);
      lines.push(`  - REGRESSION ${loc}: actual=${reg.actual} > ceiling=${reg.ceiling} (+${reg.delta})`);
    }
    if (r.regressions.length > 25) lines.push(`  ... (${r.regressions.length - 25} more regressions)`);
    return `${lines.join('\n')}\n`;
  }
  const lines = [`[${tag}] ui-taste-check target=${report.target} files=${s.filesScanned} passed=${s.passed} blocked=${s.blocked} not_checked=${s.notChecked} findings=${s.totalFindings}`];
  if (report.reason) lines.push(`reason: ${report.reason}`);
  for (const [id, n] of Object.entries(s.byRule)) if (n > 0) lines.push(`  ${id}: ${n}`);
  for (const f of report.findings.slice(0, 25)) lines.push(`  - ${f.file}:${f.line} [${f.ruleId}] ${f.message}`);
  if (report.findings.length > 25) lines.push(`  ... (${report.findings.length - 25} more findings)`);
  return `${lines.join('\n')}\n`;
}

const exitCodeFor = (status) => (status === 'passed' ? 0 : (status === 'blocked' ? 1 : 2));

function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`ui-taste-check: ${err.message}\nUsage: node scripts/ops/ui-taste-check.js [target] [--ratchet] [--baseline <file>] [--json]\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write('Usage: node scripts/ops/ui-taste-check.js [target] [--ratchet] [--baseline <file>] [--json]\n');
    return 0;
  }
  const report = runCheckWithOptions(opts, process.cwd());
  process.stdout.write(opts.json ? `${JSON.stringify(report, null, 2)}\n` : formatText(report));
  return exitCodeFor(report.status);
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  REPO_ROOT,
  DEFAULT_TARGET,
  DEFAULT_BASELINE_PATH,
  parseArgs,
  validateBaselineSchema,
  loadBaseline,
  runCheck,
  evaluateRatchet,
  runCheckWithOptions,
  formatText,
  exitCodeFor,
  main,
};
