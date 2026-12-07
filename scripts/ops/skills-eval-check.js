#!/usr/bin/env node
'use strict';

/**
 * ADR-014 §4 rule 6 Skills Eval & README Truthfulness Verifier CLI (GT-F.159).
 * Wires `src/core/skills-eval-harness.js` into a fail-closed production CLI with
 * O_NOFOLLOW | O_NONBLOCK bounded file reads and three-state honesty.
 *
 * Exit codes:
 *   0  PASSED      README check states truthfully match RESULTS.json
 *                  (and under --strict, every skill has passing positive & negative evals)
 *   1  BLOCKED     Untruthful README claim, incomplete/failed eval verdict, missing eval file,
 *                  or --strict with unverified (NOT CHECKED) skills
 *   2  NOT CHECKED Missing/unreadable/malformed RESULTS.json or README.md, unsafe symlink/FIFO,
 *                  empty/missing skills directory, or invalid CLI arguments
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  STATUS,
  parseEvalResults,
  evaluateSkillResult,
  parseReadmeCheckStates,
  verifyReadmeCheckStates,
} = require('../../src/core/skills-eval-harness');

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_SKILLS_DIR = path.join(REPO_ROOT, '.claude', 'skills');
const DEFAULT_RESULTS_PATH = path.join(REPO_ROOT, 'evals', 'RESULTS.json');
const DEFAULT_README_PATH = path.join(DEFAULT_SKILLS_DIR, 'README.md');
const MAX_FILE_BYTES = 1024 * 1024;
const CHUNK_BYTES = 16 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;
const BOOLEAN_FLAGS = new Set(['--help', '-h', '--json', '--strict']);
const VALUE_FLAGS = new Set(['--skills-dir', '--results', '--readme']);

function readBoundedRegularFile(filePath, maxBytes = MAX_FILE_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return { ok: false, exists: false, code: 'invalid-path', reason: 'Path must be a non-empty string without null bytes' };
  }
  let fd;
  try {
    fd = fs.openSync(path.resolve(filePath), fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    const code = err && err.code;
    if (code === 'ENOENT') return { ok: false, exists: false, code: 'not-found', reason: 'File not found (ENOENT)' };
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, exists: true, code: 'symlink-refused', reason: 'Symlink refused (O_NOFOLLOW)' };
    return { ok: false, exists: true, code: 'file-unreadable', reason: code || (err && err.message) || 'File unreadable' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, exists: true, code: 'not-regular-file', reason: 'Not a regular file (FIFO or special file refused)' };
    if (st.size > maxBytes) return { ok: false, exists: true, code: 'file-too-large', reason: `File exceeds ${maxBytes} bytes` };
    const chunks = [];
    const buf = Buffer.allocUnsafe(CHUNK_BYTES);
    let total = 0;
    while (true) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, exists: true, code: 'file-too-large', reason: `File exceeds ${maxBytes} bytes` };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, exists: true, text: Buffer.concat(chunks, total).toString('utf8') };
  } catch (err) {
    return { ok: false, exists: true, code: 'file-unreadable', reason: (err && (err.code || err.message)) || 'File read error' };
  } finally {
    fs.closeSync(fd);
  }
}

function isRegularFileSafe(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'OPEN_FAILED' };
  }
  try {
    return { ok: fs.fstatSync(fd).isFile(), code: 'OK' };
  } catch (err) {
    return { ok: false, code: (err && err.code) || 'FSTAT_FAILED' };
  } finally {
    fs.closeSync(fd);
  }
}

function assignValueFlag(opts, flag, val, explicit) {
  if (flag === '--skills-dir') { opts.skillsDir = path.resolve(val); explicit.skillsDir = true; }
  else if (flag === '--results') opts.results = path.resolve(val);
  else if (flag === '--readme') { opts.readme = path.resolve(val); explicit.readme = true; }
}

function parseArgs(argv) {
  const opts = {
    skillsDir: DEFAULT_SKILLS_DIR,
    results: DEFAULT_RESULTS_PATH,
    readme: DEFAULT_README_PATH,
    strict: false,
    json: false,
    help: false,
  };
  const explicit = { skillsDir: false, readme: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const eqIdx = a.indexOf('=');
    if (eqIdx !== -1) {
      const flag = a.slice(0, eqIdx);
      const val = a.slice(eqIdx + 1);
      if (BOOLEAN_FLAGS.has(flag)) return { error: `Flag ${flag} does not accept a value` };
      if (!VALUE_FLAGS.has(flag)) return { error: `Unknown argument: ${a}` };
      if (!val || val.includes('\0')) return { error: `Missing or invalid value for ${flag}` };
      assignValueFlag(opts, flag, val, explicit);
      continue;
    }
    if (a === '--help' || a === '-h') { opts.help = true; continue; }
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--strict') { opts.strict = true; continue; }
    if (VALUE_FLAGS.has(a)) {
      const val = argv[i + 1];
      if (!val || val.startsWith('-') || val.includes('\0')) return { error: `Missing value for ${a}` };
      i += 1;
      assignValueFlag(opts, a, val, explicit);
      continue;
    }
    return { error: `Unknown argument: ${a}` };
  }
  if (explicit.skillsDir && !explicit.readme) opts.readme = path.join(opts.skillsDir, 'README.md');
  return opts;
}

function makeNotCheckedReport({ code, reason, strict, skillsDir, resultsPath, readmePath }) {
  return {
    status: STATUS.NOT_CHECKED,
    evalCoverageStatus: STATUS.NOT_CHECKED,
    mode: strict ? 'strict' : 'truthfulness',
    strict,
    exitCode: 2,
    skillsDir,
    resultsPath,
    readmePath,
    summary: {
      totalSkills: 0, passed: 0, blocked: 0, notChecked: 0,
      readmeRows: 0, readmeCheckedClaims: 0, readmeVerifiedClaims: 0, readmeUnverifiedClaims: 0,
    },
    skills: [],
    readme: [],
    findings: [{ code, skill: null, status: STATUS.NOT_CHECKED, message: reason }],
  };
}

function runSkillsEvalCheck(opts = {}) {
  const skillsDir = path.resolve(opts.skillsDir || DEFAULT_SKILLS_DIR);
  const resultsPath = path.resolve(opts.results || DEFAULT_RESULTS_PATH);
  const readmePath = path.resolve(opts.readme || path.join(skillsDir, 'README.md'));
  const strict = Boolean(opts.strict);
  const ctx = { strict, skillsDir, resultsPath, readmePath };

  let dirStat;
  try {
    dirStat = fs.lstatSync(skillsDir);
  } catch (err) {
    const code = err && err.code === 'ENOENT' ? 'skills-dir-missing' : 'dir-unreadable';
    return makeNotCheckedReport({ ...ctx, code, reason: `Skills directory unavailable (${skillsDir}): ${(err && (err.code || err.message)) || 'unreadable'}` });
  }
  if (dirStat.isSymbolicLink()) return makeNotCheckedReport({ ...ctx, code: 'symlink-refused', reason: `Skills directory symlink refused: ${skillsDir}` });
  if (!dirStat.isDirectory()) return makeNotCheckedReport({ ...ctx, code: 'not-a-directory', reason: `Skills path is not a directory: ${skillsDir}` });

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(skillsDir, { withFileTypes: true });
  } catch (err) {
    return makeNotCheckedReport({ ...ctx, code: 'dir-unreadable', reason: `Skills directory unreadable (${skillsDir}): ${(err && (err.code || err.message)) || 'unreadable'}` });
  }
  const skillNames = dirEntries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'evals')
    .map((e) => e.name)
    .sort();
  if (skillNames.length === 0) return makeNotCheckedReport({ ...ctx, code: 'no-skills-found', reason: `No skill directories found in ${skillsDir}` });

  const readmeRead = readBoundedRegularFile(readmePath);
  if (!readmeRead.ok) return makeNotCheckedReport({ ...ctx, code: readmeRead.code, reason: `README.md (${readmePath}): ${readmeRead.reason}` });

  const resultsRead = readBoundedRegularFile(resultsPath);
  if (!resultsRead.ok) return makeNotCheckedReport({ ...ctx, code: resultsRead.code, reason: `RESULTS.json (${resultsPath}): ${resultsRead.reason}` });

  const parsed = parseEvalResults(resultsRead.text);
  if (!parsed.ok) return makeNotCheckedReport({ ...ctx, code: parsed.code, reason: `RESULTS.json (${resultsPath}): ${parsed.reasons.join('; ')}` });

  const findings = [];
  const evalMap = new Map();
  const skills = skillNames.map((name) => {
    const evDir = path.join(skillsDir, name, 'evals');
    const ev = evaluateSkillResult(name, parsed.skills[name] || null, {
      hasPositiveFile: isRegularFileSafe(path.join(evDir, 'positive.md')).ok,
      hasNegativeFile: isRegularFileSafe(path.join(evDir, 'negative.md')).ok,
    });
    evalMap.set(name, ev);
    if (ev.status === STATUS.BLOCKED) findings.push({ code: ev.code, skill: name, status: STATUS.BLOCKED, message: `${name}: ${ev.reasons.join('; ')}` });
    return ev;
  });

  const readmeRows = parseReadmeCheckStates(readmeRead.text);
  const readmeCheck = verifyReadmeCheckStates(readmeRows, evalMap);
  findings.push(...readmeCheck.findings);

  const counts = { passed: 0, blocked: 0, notChecked: 0 };
  for (const s of skills) {
    if (s.status === STATUS.PASSED) counts.passed += 1;
    else if (s.status === STATUS.BLOCKED) counts.blocked += 1;
    else counts.notChecked += 1;
  }

  const evalCoverageStatus = findings.length > 0
    ? STATUS.BLOCKED
    : (counts.notChecked > 0 ? STATUS.NOT_CHECKED : STATUS.PASSED);

  if (strict && counts.notChecked > 0) {
    findings.push({
      code: 'strict-unverified-skills',
      skill: null,
      status: STATUS.BLOCKED,
      message: `Strict mode requires recorded passing evals for all skills (${counts.notChecked}/${skills.length} remain NOT CHECKED)`,
    });
  }

  const status = findings.length > 0 ? STATUS.BLOCKED : STATUS.PASSED;
  return {
    status,
    evalCoverageStatus,
    mode: strict ? 'strict' : 'truthfulness',
    strict,
    exitCode: status === STATUS.PASSED ? 0 : 1,
    skillsDir,
    resultsPath,
    readmePath,
    resultsDate: parsed.date,
    resultsModel: parsed.model,
    resultsProvenance: parsed.provenance,
    summary: {
      totalSkills: skills.length,
      passed: counts.passed,
      blocked: counts.blocked,
      notChecked: counts.notChecked,
      readmeRows: readmeRows.length,
      readmeCheckedClaims: readmeCheck.checkedClaims,
      readmeVerifiedClaims: readmeCheck.verifiedClaims,
      readmeUnverifiedClaims: readmeCheck.findings.filter((f) => f.code === 'unverified-readme-claim').length,
    },
    skills,
    readme: readmeRows,
    findings,
  };
}

function formatHelp() {
  return [
    'Usage: node scripts/ops/skills-eval-check.js [options]',
    'Options:',
    '  --skills-dir <path>  Skill folders root (default: .claude/skills)',
    '  --results <path>     RESULTS.json ledger path (default: evals/RESULTS.json)',
    '  --readme <path>      Skills README.md path (default: <skills-dir>/README.md)',
    '  --strict             Fail closed (exit 1) when any skill remains NOT CHECKED',
    '  --json               Emit machine-readable JSON report',
    '  --help, -h           Show this help and exit 0',
    'Exit codes: 0 PASSED, 1 BLOCKED, 2 NOT CHECKED.',
    '',
  ].join('\n');
}

function formatReport(report) {
  const s = report.summary;
  const lines = [
    `skills-eval-check: ${report.status} [${report.mode}] (${s.passed}/${s.totalSkills} evals passed, ${s.blocked} blocked, ${s.notChecked} not checked; eval coverage: ${report.evalCoverageStatus})`,
  ];
  for (const f of report.findings || []) lines.push(`  * [${f.code}]${f.skill ? ` ${f.skill}:` : ''} ${f.message}`);
  for (const sk of report.skills || []) lines.push(`  - ${sk.skill}: ${sk.status} (positive=${sk.positive || 'none'}, negative=${sk.negative || 'none'})`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const parsed = parseArgs(argv);
  if (parsed.error) { process.stderr.write(`skills-eval-check: NOT CHECKED (${parsed.error})\n`); return 2; }
  if (parsed.help) { process.stdout.write(formatHelp()); return 0; }
  const report = runSkillsEvalCheck(parsed);
  process.stdout.write(parsed.json ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
  return report.exitCode;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  DEFAULT_SKILLS_DIR, DEFAULT_RESULTS_PATH, DEFAULT_README_PATH, MAX_FILE_BYTES,
  readBoundedRegularFile, parseArgs, runSkillsEvalCheck, formatReport, formatHelp, main,
};
