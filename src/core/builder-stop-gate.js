'use strict';

/**
 * Builder Enforcement Stop Gate (GT-F.138).
 * Refuses stop while named tests or typecheck are red, while the diff deletes,
 * skips, or weakens tests or adds blanket disables, or while checks cannot run.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { isTestPath, testSubjectStem } = require('./test-paths');
const { isSafeRevision, resolveDiffBase } = require('./diff-base');
const { maskSource } = require('./source-strip');

const TEST_CASE_RE = /^\s*(?:it|test|describe)\s*\(/;
const SKIP_CALL_RE = /\b(?:it|test|describe)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(/;
const SKIP_OPT_RE = /\{\s*[^}]*\bskip\s*:\s*true\b/;
const ASSERTION_RE = /(?<![\w$])(?:assert(?:\.\w+)*|expect)\s*\(/;
const BLANKET_DISABLE_RE = /^\s*(?:\/\/|\/\*)\s*(?:eslint[-]disable|gatetest[-]ignore)\b/i;
const CODE_EXT_RE = /\.[cm]?[jt]sx?$/;
const SUITE_PASS_RE = /^SUITE:\s*PASSED/m;
const SUITE_LINE_RE = /^SUITE:\s*/m;
const FAIL_LINE_RE = /^(?:✗ |not ok|# fail|SUITE:\s*FAILED)/;

function cleanDiffPath(raw) {
  const token = String(raw || '').split('\t')[0].trim().replace(/^"(.*)"$/, '$1');
  return token === '/dev/null' ? '/dev/null' : token.replace(/^[ab]\//, '').replace(/\\/g, '/');
}

function makeViolation(rule, file, line, reason, snippet) {
  return { rule, file, line, reason, snippet: String(snippet || '').trim().slice(0, 120) };
}

function parseUnifiedDiff(diffText) {
  const files = [];
  let cur = null;
  let oldLine = 0;
  let newLine = 0;
  const open = (file, oldPath = '', newPath = '') => {
    cur = { file, oldPath, newPath, deletedFile: false, isTest: false, added: [], removed: [] };
    files.push(cur);
  };
  for (const line of diffText.split(/\r?\n/)) {
    const hdr = /^diff --git a\/(.+) b\/(.+)$/.exec(line);
    if (hdr) { open(cleanDiffPath(hdr[2]), cleanDiffPath(hdr[1]), cleanDiffPath(hdr[2])); continue; }
    if (cur && line.startsWith('deleted file mode ')) { cur.deletedFile = true; continue; }
    if (line.startsWith('--- ')) {
      const p = cleanDiffPath(line.slice(4));
      if (!cur) open(p === '/dev/null' ? '' : p, p);
      else if (p !== '/dev/null') { cur.oldPath = p; if (!cur.file) cur.file = p; }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const p = cleanDiffPath(line.slice(4));
      if (!cur) open(p === '/dev/null' ? '' : p, '', p);
      if (p === '/dev/null') { cur.deletedFile = true; cur.file = cur.oldPath || cur.file; }
      else { cur.newPath = p; cur.file = p; }
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { oldLine = Number(hunk[1]); newLine = Number(hunk[2]); continue; }
    if (!cur) continue;
    if (line.startsWith('+')) { cur.added.push({ line: newLine, text: line.slice(1) }); newLine += 1; }
    else if (line.startsWith('-')) { cur.removed.push({ line: oldLine, text: line.slice(1) }); oldLine += 1; }
    else if (line.startsWith(' ')) { oldLine += 1; newLine += 1; }
  }
  for (const entry of files) entry.isTest = isTestPath(entry.file);
  return files.filter((f) => Boolean(f.file));
}

function unmatchedRemoved(removed, added) {
  const counts = new Map();
  let extraAdded = 0;
  for (const item of added) counts.set(item.text.trim(), (counts.get(item.text.trim()) || 0) + 1);
  const leftover = [];
  for (const item of removed) {
    const key = item.text.trim();
    const hit = counts.get(key) || 0;
    if (hit > 0) counts.set(key, hit - 1);
    else leftover.push(item);
  }
  for (const n of counts.values()) extraAdded += n;
  return extraAdded >= leftover.length ? [] : leftover.slice(0, leftover.length - extraAdded);
}

function inspectTestEntry(entry, deletedStems, violations) {
  if (entry.deletedFile) {
    violations.push(makeViolation('test-file-deleted', entry.file, 1, `Test file deleted: ${entry.file}`, entry.file));
    return;
  }
  const masked = (line) => maskSource(line.text, entry.file);
  const codeOnly = (list, re) => list.filter((l) => re.test(masked(l)));
  for (const item of entry.added) {
    const code = masked(item);
    if (SKIP_CALL_RE.test(code) || SKIP_OPT_RE.test(code)) {
      violations.push(makeViolation('test-skip-added', entry.file, item.line, `Test skip/isolation added in ${entry.file}:${item.line}`, item.text));
    }
  }
  for (const dropped of unmatchedRemoved(codeOnly(entry.removed, TEST_CASE_RE), codeOnly(entry.added, TEST_CASE_RE))) {
    violations.push(makeViolation('test-case-deleted', entry.file, dropped.line, `Test case deleted without replacement in ${entry.file}:${dropped.line}`, dropped.text));
  }
  if (deletedStems.has(testSubjectStem(entry.file))) return;
  for (const dropped of unmatchedRemoved(codeOnly(entry.removed, ASSERTION_RE), codeOnly(entry.added, ASSERTION_RE))) {
    violations.push(makeViolation('assertion-deleted', entry.file, dropped.line, `Assertion deleted without replacement in ${entry.file}:${dropped.line}`, dropped.text));
  }
}

function inspectDiffForTestWeakening(diffText) {
  if (typeof diffText !== 'string') {
    return { ok: false, notChecked: true, reason: 'Diff text is missing or unreadable', violations: [], summary: { filesInspected: 0, testFilesInspected: 0, violationCount: 0 } };
  }
  const files = parseUnifiedDiff(diffText);
  const deletedStems = new Set(files.filter((f) => !f.isTest && f.deletedFile).map((f) => testSubjectStem(f.file)));
  const violations = [];
  for (const entry of files) {
    if (CODE_EXT_RE.test(entry.file)) {
      for (const item of entry.added) {
        if (BLANKET_DISABLE_RE.test(item.text)) {
          violations.push(makeViolation('blanket-disable-added', entry.file, item.line, `Blanket lint/gate disable added in ${entry.file}:${item.line}`, item.text));
        }
      }
    }
    if (entry.isTest) inspectTestEntry(entry, deletedStems, violations);
  }
  return {
    ok: violations.length === 0,
    notChecked: false,
    violations,
    summary: { filesInspected: files.length, testFilesInspected: files.filter((f) => f.isTest).length, violationCount: violations.length },
  };
}

function normalizeInjectedResult(res, label) {
  if (!res || typeof res !== 'object') return { status: 'NOT_CHECKED', reason: `${label} runner returned an invalid result` };
  if (res.status === 'NOT_CHECKED' || res.notChecked === true) return { status: 'NOT_CHECKED', reason: res.reason || `${label} could not be checked` };
  const passed = res.status === 'PASSED' || res.ok === true || res.passed === true || res.exitCode === 0;
  const failed = res.status === 'BLOCKED' || res.ok === false || res.passed === false || (typeof res.exitCode === 'number' && res.exitCode !== 0);
  if (passed && !failed) return { status: 'PASSED', reason: res.reason || `${label} passed` };
  return { status: 'BLOCKED', reason: res.reason || res.output || `${label} failed` };
}

function runNamedTests(repoRoot, rawFiles, injectedRunner) {
  const testFiles = (Array.isArray(rawFiles) ? rawFiles : String(rawFiles || '').split(',')).map((f) => String(f || '').trim()).filter(Boolean);
  if (typeof injectedRunner === 'function') {
    try { return normalizeInjectedResult(injectedRunner({ repoRoot, testFiles }), 'Named tests'); }
    catch (err) { return { status: 'NOT_CHECKED', reason: `Test runner error: ${err && err.message ? err.message : String(err)}` }; }
  }
  if (!testFiles.length) return { status: 'BLOCKED', reason: 'No named test files provided; builder must run named tests' };
  const runnerPath = path.join(repoRoot, 'scripts', 'run-tests.js');
  if (!fs.existsSync(runnerPath)) return { status: 'NOT_CHECKED', reason: `Test runner not found at ${runnerPath}` };
  const missing = testFiles.filter((f) => !fs.existsSync(path.resolve(repoRoot, f)));
  if (missing.length) return { status: 'BLOCKED', reason: `Named test file(s) missing: ${missing.join(', ')}` };
  const proc = spawnSync(process.execPath, [runnerPath, '--timeout', '60000', ...testFiles], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (proc.error) return { status: 'NOT_CHECKED', reason: `Test runner failed to spawn: ${proc.error.message}` };
  if (proc.signal) return { status: 'NOT_CHECKED', reason: `Test runner killed by signal ${proc.signal}` };
  const output = `${proc.stdout || ''}\n${proc.stderr || ''}`.trim();
  if (proc.status === 0 && SUITE_PASS_RE.test(output)) return { status: 'PASSED', reason: `${testFiles.length} named test file(s) passed` };
  if (proc.status !== 0 && SUITE_LINE_RE.test(output)) {
    const details = output.split(/\r?\n/).filter((l) => FAIL_LINE_RE.test(l)).slice(0, 5).join(' | ');
    return { status: 'BLOCKED', reason: details || `Named tests failed (exit ${proc.status})` };
  }
  return { status: 'NOT_CHECKED', reason: `Test runner ended without a SUITE verdict (exit ${proc.status})` };
}

function runOptionalTypecheck(repoRoot, runTypecheck) {
  if (!runTypecheck) return { status: 'SKIPPED', requested: false, reason: 'Typecheck not requested' };
  if (typeof runTypecheck === 'function') {
    try { return { ...normalizeInjectedResult(runTypecheck({ repoRoot }), 'Typecheck'), requested: true }; }
    catch (err) { return { status: 'NOT_CHECKED', requested: true, reason: `Typecheck error: ${err && err.message ? err.message : String(err)}` }; }
  }
  const target = [repoRoot, path.join(repoRoot, 'website')].find((d) => fs.existsSync(path.join(d, 'tsconfig.json')) && fs.existsSync(path.join(d, 'node_modules', '.bin', 'tsc')));
  if (!target) return { status: 'NOT_CHECKED', requested: true, reason: 'Typecheck requested but tsconfig.json or tsc binary not found' };
  const proc = spawnSync(path.join(target, 'node_modules', '.bin', 'tsc'), ['--noEmit'], { cwd: target, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (proc.error) return { status: 'NOT_CHECKED', requested: true, reason: `Typecheck failed to spawn: ${proc.error.message}` };
  if (proc.signal) return { status: 'NOT_CHECKED', requested: true, reason: `Typecheck killed by signal ${proc.signal}` };
  if (proc.status === 0) return { status: 'PASSED', requested: true, reason: 'Typecheck passed' };
  const excerpt = `${proc.stdout || ''}\n${proc.stderr || ''}`.trim().split(/\r?\n/).slice(0, 4).join(' | ');
  return { status: 'BLOCKED', requested: true, reason: excerpt || `Typecheck failed (exit ${proc.status})` };
}

function readGitDiff(repoRoot, baseRef) {
  if (baseRef !== undefined && baseRef !== null && baseRef !== '' && !isSafeRevision(baseRef)) {
    return { ok: false, reason: `Unsafe git baseRef: ${String(baseRef).slice(0, 60)}` };
  }
  let targetRef = null;
  if (baseRef) {
    const mb = spawnSync('git', ['merge-base', baseRef, 'HEAD'], { cwd: repoRoot, encoding: 'utf8' });
    if (!mb.error && mb.status === 0 && mb.stdout.trim()) targetRef = mb.stdout.trim();
    else {
      const rev = spawnSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], { cwd: repoRoot, encoding: 'utf8' });
      if (!rev.error && rev.status === 0 && rev.stdout.trim()) targetRef = rev.stdout.trim();
      else return { ok: false, reason: `Cannot resolve git base ref "${baseRef}" in ${repoRoot}` };
    }
  } else {
    const resolved = resolveDiffBase({ projectRoot: repoRoot });
    targetRef = resolved ? resolved.mergeBase : 'HEAD';
  }
  const diff = spawnSync('git', ['diff', '--unified=3', targetRef], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  if (diff.error || diff.status !== 0) {
    return { ok: false, reason: `git diff failed: ${diff.error ? diff.error.message : (diff.stderr || `exit ${diff.status}`).trim()}` };
  }
  return { ok: true, diffText: diff.stdout || '', baseRef: targetRef };
}

function formatDiffVerdict(inspected) {
  if (inspected.notChecked) return { status: 'NOT_CHECKED', reason: inspected.reason, violations: [], summary: inspected.summary };
  if (inspected.ok) return { status: 'PASSED', reason: 'No test deletions, skips, or weakening detected', violations: [], summary: inspected.summary };
  return {
    status: 'BLOCKED',
    reason: inspected.violations.map((v) => `${v.file}:${v.line} [${v.rule}] ${v.reason}`).join('; '),
    violations: inspected.violations,
    summary: inspected.summary,
  };
}

function evaluateBuilderStop(opts = {}) {
  const repoRoot = opts.repoRoot ? path.resolve(opts.repoRoot) : process.cwd();
  const tests = runNamedTests(repoRoot, opts.testFiles, opts.runTests);
  const typecheck = runOptionalTypecheck(repoRoot, opts.runTypecheck);
  let diff;
  if (opts.diffText !== undefined) diff = formatDiffVerdict(inspectDiffForTestWeakening(opts.diffText));
  else {
    const raw = readGitDiff(repoRoot, opts.baseRef);
    diff = raw.ok ? formatDiffVerdict(inspectDiffForTestWeakening(raw.diffText)) : { status: 'NOT_CHECKED', reason: raw.reason, violations: [] };
  }
  const active = [tests, typecheck, diff].filter((c) => c.status !== 'SKIPPED');
  const reasons = active.filter((c) => c.status !== 'PASSED').map((c) => c.reason);
  const status = active.some((c) => c.status === 'BLOCKED') ? 'BLOCKED' : active.some((c) => c.status === 'NOT_CHECKED') ? 'NOT_CHECKED' : 'PASSED';
  return { allowStop: status === 'PASSED', status, reasons, checks: { tests, typecheck, diff } };
}

module.exports = { inspectDiffForTestWeakening, evaluateBuilderStop };
