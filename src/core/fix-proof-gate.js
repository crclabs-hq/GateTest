'use strict';

/**
 * Isolated fix-proof verification gate (GT-F.130).
 *
 * Re-runs the flagging module/rule AND the repository's test command on an
 * isolated sandbox copy of the patched tree. Fail-closed: PROVEN only when
 * both checks pass; any failure, timeout, new blocking finding, path escape,
 * or NOT_CHECKED state withholds the fix. Never mutates `projectRoot`.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { copyTreeForSandbox, removeTree } = require('./tree-copy');
const { repoRelative, toPosix } = require('./repo-path');
const { ruleIdentity } = require('./rule-identity');
const { diagnosticText } = require('./diagnostic');
const { tailOutput, scrubLocalPaths } = require('./fix-proof');
const { checkPatchSyntax } = require('./fix-guard');
const { screenPatchContent } = require('./patch-security-screen');
const { buildMicroVmScanJobSpec, verifyMicroVmDispatchResult } = require('./microvm-job-contract');

const DEFAULT_TIMEOUT_MS = 60_000;
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const SHELL_META_RE = /[;&|`$<>()\n\r]/;
const PROOF_STATUS = Object.freeze({ PROVEN: 'PROVEN', NOT_PROVEN: 'NOT_PROVEN' });
const CHECK_STATUS = Object.freeze({ PASSED: 'PASSED', FAILED: 'FAILED', NOT_CHECKED: 'NOT_CHECKED' });

const isInsideRoot = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);
const normRelPath = (p) => toPosix(String(p || '')).replace(/^\.\//, '');
const cmdLabelOf = (cmd) => (Array.isArray(cmd) ? cmd.join(' ') : (cmd ? String(cmd) : null));

function resolveContainedPath(sandboxRoot, rawPath) {
  const reject = (reason) => ({ ok: false, reason });
  if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.includes('\0')) return reject('Patch path rejected: empty or invalid path');
  const trimmed = rawPath.trim();
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || /^[\\/]/.test(trimmed)) return reject('Patch path rejected: absolute paths are not allowed');
  if (trimmed.replace(/\\/g, '/').split('/').some((seg) => seg === '..')) return reject('Patch path rejected: escapes sandbox root');
  const resolved = path.resolve(sandboxRoot, trimmed);
  const rel = path.relative(sandboxRoot, resolved);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return reject('Patch path rejected: escapes sandbox root');

  let cur = resolved;
  let deepestExisting = sandboxRoot;
  while (cur.length >= sandboxRoot.length) {
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return reject('Patch path rejected: symbolic link escape');
      if (deepestExisting === sandboxRoot) deepestExisting = cur;
    } catch (err) {
      if (err && err.code !== 'ENOENT') return reject('Patch path rejected: path could not be verified');
    }
    if (cur === sandboxRoot) break;
    cur = path.dirname(cur);
  }
  try {
    if (!isInsideRoot(sandboxRoot, fs.realpathSync(deepestExisting))) return reject('Patch path rejected: resolves outside sandbox root');
  } catch {
    return reject('Patch path rejected: canonical path check failed');
  }
  return { ok: true, absPath: resolved, relPath: toPosix(rel) };
}

function applyPatchesInSandbox(sandboxRoot, patches, screenOpts = {}) {
  if (!Array.isArray(patches) || patches.length === 0) return { ok: false, reason: 'No candidate patches were provided' };
  const items = [];
  for (const patch of patches) {
    const content = patch && (patch.content ?? patch.fixed);
    if (typeof content !== 'string') return { ok: false, reason: 'Patch rejected: patch content must be a string' };
    const check = resolveContainedPath(sandboxRoot, patch && (patch.file ?? patch.path));
    if (!check.ok) return check;
    let before = '';
    try {
      const st = fs.lstatSync(check.absPath);
      if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: `Patch path rejected: ${check.relPath} is not a regular file` };
      before = fs.readFileSync(check.absPath, 'utf8');
    } catch (err) {
      if (!err || err.code !== 'ENOENT') return { ok: false, reason: `Patch path rejected: ${check.relPath} unreadable (${(err && err.code) || 'error'})` };
    }
    const screen = screenPatchContent(before, content, check.relPath, screenOpts);
    if (!screen.ok) {
      return {
        ok: false,
        reason: `Security screen rejected patch for ${check.relPath}: ${screen.reason}`,
        securityCheck: { status: screen.state === 'not_checked' ? CHECK_STATUS.NOT_CHECKED : CHECK_STATUS.FAILED, passed: false, state: screen.state, reason: screen.reason, classes: screen.classes },
      };
    }
    items.push({ absPath: check.absPath, relPath: check.relPath, content });
  }
  for (const item of items) {
    try {
      const dir = path.dirname(item.absPath);
      fs.mkdirSync(dir, { recursive: true });
      if (!isInsideRoot(sandboxRoot, fs.realpathSync(dir))) return { ok: false, reason: 'Patch path rejected: target directory resolves outside sandbox root' };
      fs.writeFileSync(item.absPath, item.content, 'utf8');
    } catch (err) {
      return { ok: false, reason: `Patch path rejected: ${item.relPath} could not be written (${(err && err.code) || 'error'})` };
    }
  }
  return { ok: true, patchedFiles: [...new Set(items.map((i) => i.relPath))], securityCheck: { status: CHECK_STATUS.PASSED, passed: true, state: 'clean', reason: null, classes: [] } };
}

function normalizeFinding(raw, sandboxRoot) {
  const rawFile = raw && (raw.file || raw.filePath) ? String(raw.file || raw.filePath) : '';
  const file = rawFile ? (path.isAbsolute(rawFile) ? repoRelative(sandboxRoot, rawFile) : normRelPath(rawFile)) : '';
  return { name: String((raw && (raw.name || raw.ruleId)) || ''), ruleId: String((raw && raw.ruleId) || ruleIdentity(raw) || ''), file, line: Number.isFinite(raw && raw.line) ? raw.line : null, severity: String((raw && raw.severity) || 'error'), wouldBlock: raw && raw.wouldBlock, blocking: raw && raw.blocking, message: String((raw && raw.message) || '') };
}

const isBlockingFinding = (f) => Boolean(f) && ((f.wouldBlock === true || f.blocking === true) || (f.wouldBlock !== false && f.blocking !== false && f.severity === 'error'));

function matchesOriginalFinding(f, targetFile, ruleId) {
  if (targetFile && f.file && f.file !== targetFile) return false;
  if (!ruleId) return true;
  return f.ruleId === ruleId || f.name === ruleId || f.name.startsWith(`${ruleId}:`) || f.ruleId.endsWith(`:${ruleId}`);
}

async function defaultRunModuleCheck({ sandboxDir, moduleId }) {
  if (!moduleId || typeof moduleId !== 'string') return { status: CHECK_STATUS.NOT_CHECKED, reason: 'No flagging moduleId was supplied for rule re-run' };
  const { GateTestConfig } = require('./config');
  const { ModuleRegistry } = require('./registry');
  const { GateTestRunner } = require('./runner');
  const registry = new ModuleRegistry();
  registry.loadBuiltIn();
  const mod = registry.get(moduleId);
  if (!mod) return { status: CHECK_STATUS.NOT_CHECKED, reason: `Flagging module "${moduleId}" is not available` };
  const runner = new GateTestRunner(new GateTestConfig(sandboxDir), { silent: true, moduleName: moduleId });
  runner.register(moduleId, mod);
  return runner.run([moduleId]);
}

function extractModuleOutcome(raw, sandboxRoot) {
  if (!raw || typeof raw !== 'object') return { status: CHECK_STATUS.NOT_CHECKED, findings: [], reason: 'Rule re-run returned no structured result' };
  if (raw.status === CHECK_STATUS.NOT_CHECKED || raw.gateStatus === 'NOT_CHECKED' || raw.nothingChecked === true) return { status: CHECK_STATUS.NOT_CHECKED, findings: [], reason: raw.reason || 'Rule re-run reported not-checked on sandbox' };
  if (Array.isArray(raw.results)) {
    const findings = [];
    let moduleError = false;
    for (const modRes of raw.results) {
      if (modRes && (modRes.status === 'not-checked' || modRes.status === 'skipped')) return { status: CHECK_STATUS.NOT_CHECKED, findings: [], reason: 'Flagging module reported not-checked on sandbox' };
      let modFailing = 0;
      for (const c of (modRes && modRes.checks) || []) {
        if (c && c.passed === false) { findings.push(normalizeFinding(c, sandboxRoot)); modFailing++; }
      }
      if (modRes && modRes.error && modFailing === 0) moduleError = true;
    }
    return moduleError && findings.length === 0 ? { status: CHECK_STATUS.FAILED, findings: [], reason: 'Flagging module errored during sandbox re-run' } : { status: null, findings, reason: null };
  }
  const rawList = Array.isArray(raw.findings) ? raw.findings : (Array.isArray(raw.checks) ? raw.checks.filter((c) => c && c.passed === false) : []);
  const findings = rawList.map((f) => normalizeFinding(f, sandboxRoot));
  return { status: raw.passed === false && findings.length === 0 ? CHECK_STATUS.FAILED : null, findings, reason: raw.reason || null };
}

async function runRuleStep({ sandboxRoot, projectRoot, moduleId, ruleId, targetFile, patchedFiles, runModuleCheck }) {
  const normTarget = targetFile ? normRelPath(targetFile) : null;
  const base = { moduleId: moduleId || null, ruleId: ruleId || null, targetFile: normTarget, remainingMatches: [], newBlockingFindings: [] };
  const runner = typeof runModuleCheck === 'function' ? runModuleCheck : defaultRunModuleCheck;
  let raw;
  try { raw = await runner({ sandboxDir: sandboxRoot, projectRoot, moduleId, ruleId, targetFile: normTarget, patchedFiles }); } catch (err) {
    return { ...base, status: CHECK_STATUS.FAILED, passed: false, originalFindingGone: null, reason: 'Rule re-run failed unexpectedly', diagnostic: diagnosticText(err) };
  }
  const out = extractModuleOutcome(raw, sandboxRoot);
  if (out.status === CHECK_STATUS.NOT_CHECKED) return { ...base, status: CHECK_STATUS.NOT_CHECKED, passed: false, originalFindingGone: null, reason: out.reason };
  if (out.status === CHECK_STATUS.FAILED) return { ...base, status: CHECK_STATUS.FAILED, passed: false, originalFindingGone: false, reason: out.reason || 'Rule re-run failed' };
  const patchedSet = new Set(normTarget ? [...patchedFiles, normTarget] : patchedFiles);
  const remainingMatches = out.findings.filter((f) => matchesOriginalFinding(f, normTarget, ruleId));
  const newBlockingFindings = out.findings.filter((f) => isBlockingFinding(f) && (!f.file || patchedSet.has(f.file)));
  if (remainingMatches.length > 0) return { ...base, status: CHECK_STATUS.FAILED, passed: false, originalFindingGone: false, remainingMatches, newBlockingFindings, reason: `Original finding (${ruleId || moduleId || 'rule'}) still fires after patch` };
  if (newBlockingFindings.length > 0) return { ...base, status: CHECK_STATUS.FAILED, passed: false, originalFindingGone: true, remainingMatches, newBlockingFindings, reason: `Patch introduced ${newBlockingFindings.length} blocking finding(s) on patched files` };
  return { ...base, status: CHECK_STATUS.PASSED, passed: true, originalFindingGone: true, reason: null };
}

function parseCommandArgv(command) {
  if (Array.isArray(command)) {
    const clean = command.map((s) => (typeof s === 'string' ? s.trim() : '')).filter(Boolean);
    return clean.length > 0 ? { ok: true, file: clean[0], args: clean.slice(1), display: clean.join(' ') } : { ok: false, reason: 'Test command array is empty' };
  }
  const trimmed = typeof command === 'string' ? command.trim() : '';
  if (!trimmed) return { ok: false, reason: 'Test command is empty' };
  if (SHELL_META_RE.test(trimmed)) return { ok: false, reason: 'Test command rejected: shell control operators are not permitted' };
  const tokens = [...trimmed.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]);
  return tokens.length > 0 ? { ok: true, file: tokens[0], args: tokens.slice(1), display: trimmed } : { ok: false, reason: 'Test command is empty' };
}

function parseTestCounts(output) {
  const text = String(output || '');
  const pass = text.match(/^#\s+pass\s+(\d+)/m) || text.match(/(\d+)\s+passing\b/i);
  const fail = text.match(/^#\s+fail\s+(\d+)/m) || text.match(/(\d+)\s+failing\b/i);
  return pass || fail ? { passed: pass ? Number(pass[1]) : null, failed: fail ? Number(fail[1]) : null } : null;
}

function defaultRunTestCommand({ sandboxDir, testCommand, timeoutMs }) {
  const empty = !testCommand || (Array.isArray(testCommand) && testCommand.length === 0) || (typeof testCommand === 'string' && !testCommand.trim());
  if (empty) return Promise.resolve({ status: CHECK_STATUS.NOT_CHECKED, passed: false, command: null, exitCode: null, timedOut: false, counts: null, output: '', reason: 'No test command configured or provided' });
  const parsed = parseCommandArgv(testCommand);
  if (!parsed.ok) return Promise.resolve({ status: CHECK_STATUS.FAILED, passed: false, command: cmdLabelOf(testCommand), exitCode: null, timedOut: false, counts: null, output: '', reason: parsed.reason });
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return new Promise((resolve) => {
    execFile(parsed.file, parsed.args, { cwd: sandboxDir, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER_BYTES, windowsHide: true, env }, (err, stdout, stderr) => {
      const output = scrubLocalPaths(tailOutput([stdout, stderr].filter(Boolean).join('\n')), sandboxDir);
      const counts = parseTestCounts(output);
      if (!err) return resolve({ status: CHECK_STATUS.PASSED, passed: true, command: parsed.display, exitCode: 0, timedOut: false, counts, output, reason: null });
      const timedOut = Boolean(err.killed || err.code === 'ETIMEDOUT');
      const exitCode = typeof err.code === 'number' ? err.code : null;
      const reason = timedOut ? `Test command timed out after ${timeoutMs}ms` : (exitCode !== null ? `Test command failed with exit code ${exitCode}` : 'Test command failed to execute');
      resolve({ status: CHECK_STATUS.FAILED, passed: false, command: parsed.display, exitCode, timedOut, counts, output, reason, diagnostic: diagnosticText(err) });
    });
  });
}

async function runTestStep({ sandboxRoot, testCommand, timeoutMs, runTestCommand }) {
  if (typeof runTestCommand !== 'function') return defaultRunTestCommand({ sandboxDir: sandboxRoot, testCommand, timeoutMs });
  const command = cmdLabelOf(testCommand);
  try {
    const res = await runTestCommand({ sandboxDir: sandboxRoot, testCommand, timeoutMs });
    if (!res || res.status === CHECK_STATUS.NOT_CHECKED) return { status: CHECK_STATUS.NOT_CHECKED, passed: false, command, exitCode: null, timedOut: false, counts: null, output: '', reason: (res && res.reason) || 'Test suite was not checked' };
    const passed = res.status === CHECK_STATUS.PASSED || (res.status == null && res.passed === true && !res.timedOut);
    const output = scrubLocalPaths(tailOutput(res.output || ''), sandboxRoot);
    return { status: passed ? CHECK_STATUS.PASSED : CHECK_STATUS.FAILED, passed, command: res.command || command, exitCode: res.exitCode ?? (passed ? 0 : 1), timedOut: Boolean(res.timedOut), counts: res.counts ?? parseTestCounts(output), output, reason: passed ? null : (res.reason || 'Test suite failed') };
  } catch (err) {
    return { status: CHECK_STATUS.FAILED, passed: false, command, exitCode: null, timedOut: false, counts: null, output: '', reason: 'Test suite execution failed unexpectedly', diagnostic: diagnosticText(err) };
  }
}

// GT-C.32: customer tests never run on the GateTest host. The test step is a
// microVM job built through microvm-job-contract (zero egress, no host secrets,
// bounded). No compute tier or an unverifiable run is NOT_CHECKED, never a pass.
const vmNotChecked = (command, reason, vm) => ({ status: CHECK_STATUS.NOT_CHECKED, passed: false, command, exitCode: null, timedOut: false, counts: null, output: '', reason, vm: vm || null });

async function runMicroVmTestStep({ sandboxRoot, testCommand, timeoutMs, microvm }) {
  const command = cmdLabelOf(testCommand);
  if (!command) return vmNotChecked(null, 'No test command configured or provided');
  if (!microvm || typeof microvm.dispatch !== 'function' || typeof microvm.prepareSnapshot !== 'function') {
    return { ...vmNotChecked(command, 'No compute tier is configured or reachable for isolated test runs'), noTier: true };
  }
  try {
    const snap = await microvm.prepareSnapshot({ sandboxDir: sandboxRoot });
    const built = buildMicroVmScanJobSpec({ scanId: microvm.scanId, tenantId: microvm.tenantId, suite: 'fix-proof', tier: microvm.tier || 'small', networkPolicy: 'none', env: {}, timeoutMs: Math.max(1000, Math.min(timeoutMs, 600000)), snapshotSha256: snap && snap.snapshotSha256, snapshotUri: snap && snap.snapshotUri });
    if (!built.ok) return vmNotChecked(command, `MicroVM job spec rejected: ${built.violations.map((v) => v.code).join(', ')}`);
    const result = await microvm.dispatch(built.spec, { testCommand });
    const runId = result && typeof result.runId === 'string' && result.runId.trim() ? result.runId.trim() : null;
    const verified = verifyMicroVmDispatchResult(result);
    if (!verified.ok) return vmNotChecked(command, `MicroVM test run could not be verified: ${verified.reason}`, runId ? { runId } : null);
    if (!runId) return vmNotChecked(command, 'MicroVM test run returned no run id', null);
    const p = verified.payload;
    const output = scrubLocalPaths(tailOutput(String(p.output || '')), sandboxRoot);
    const counts = p.counts && typeof p.counts === 'object' ? { passed: Number.isFinite(p.counts.passed) ? p.counts.passed : null, failed: Number.isFinite(p.counts.failed) ? p.counts.failed : null } : parseTestCounts(output);
    const vm = { runId, tier: built.spec.tier, specDigestSha256: built.spec.specDigestSha256 };
    if (!Number.isInteger(p.testExitCode)) return vmNotChecked(command, 'MicroVM test run reported no test exit code', vm);
    const failedCount = counts && Number.isFinite(counts.failed) ? counts.failed : 0;
    const passed = p.testExitCode === 0 && failedCount === 0 && !p.testTimedOut;
    return { status: passed ? CHECK_STATUS.PASSED : CHECK_STATUS.FAILED, passed, command, exitCode: p.testExitCode, timedOut: Boolean(p.testTimedOut), counts, output, reason: passed ? null : `Test command failed in the isolated VM (exit code ${p.testExitCode}${failedCount ? `, ${failedCount} failing` : ''})`, vm };
  } catch (err) {
    return vmNotChecked(command, 'MicroVM test run failed to execute', null);
  }
}

function formatFixProofMarkdown(proof) {
  const proven = Boolean(proof && proof.proven === true);
  const rc = (proof && proof.ruleCheck) || { status: CHECK_STATUS.NOT_CHECKED };
  const tc = (proof && proof.testCheck) || { status: CHECK_STATUS.NOT_CHECKED };
  const pc = (proof && proof.parseCheck) || { status: CHECK_STATUS.NOT_CHECKED };
  const lc = (proof && proof.lintCheck) || { status: CHECK_STATUS.NOT_CHECKED };
  const ruleMeta = [rc.moduleId && `module: \`${rc.moduleId}\``, rc.ruleId && `rule: \`${rc.ruleId}\``].filter(Boolean).join(', ');
  const testMeta = [tc.command && `command: \`${tc.command}\``, tc.timedOut ? 'timed out' : (typeof tc.exitCode === 'number' ? `exit code: ${tc.exitCode}` : ''), tc.counts ? `pass: ${tc.counts.passed ?? '?'}, fail: ${tc.counts.failed ?? '?'}` : '', tc.vm && tc.vm.runId && `VM run id: \`${tc.vm.runId}\``].filter(Boolean).join(', ');
  const lines = [
    proven ? '### Fix Verification Proof — PROVEN' : (proof && proof.testsNotChecked ? '### Fix Verification Proof — TESTS NOT CHECKED' : '### Fix Verification Proof — NOT PROVEN (withheld)'),
    '',
    `- **Rule re-run:** \`${rc.status}\`${ruleMeta ? ` (${ruleMeta})` : ''}${rc.targetFile ? ` on \`${rc.targetFile}\`` : ''}`,
    rc.status === CHECK_STATUS.PASSED ? '  - Original finding cleared; 0 new blocking findings on patched files.' : (rc.reason ? `  - ${rc.reason}` : ''),
    `- **Test suite re-run:** \`${tc.status}\`${testMeta ? ` (${testMeta})` : ''}`,
    tc.status !== CHECK_STATUS.PASSED && tc.reason ? `  - ${tc.reason}` : '',
    tc.status === CHECK_STATUS.NOT_CHECKED ? '  - NOT CHECKED: no tests were run, so this change makes no claim that your tests pass.' : '',
    `- **Syntax check:** \`${pc.status}\`${pc.reason ? ` (${pc.reason})` : ''}`,
    `- **Lint:** \`${lc.status}\`${lc.reason ? ` (${lc.reason})` : ''}`,
    !proven && proof && proof.reason ? `- **Verdict:** NOT PROVEN — ${proof.reason}` : '',
  ].filter(Boolean);
  if (tc.output) lines.push('', '<details><summary>Test re-run output</summary>', '', '```text', tc.output, '```', '</details>');
  return lines.join('\n');
}

const LINT_EXTS = new Set(['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx']);
const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.json', '.eslintrc.yml', '.eslintrc.yaml'];

// GT-C.17: lint the patched files with the repo's own ESLint when configured.
// No config / no binary / no lintable file -> NOT_CHECKED (recorded, never a silent pass).
async function runLintStep({ sandboxRoot, projectRoot, patchedFiles, timeoutMs, runLint }) {
  const files = patchedFiles.filter((f) => LINT_EXTS.has(path.extname(f).toLowerCase()));
  const nc = (reason) => ({ status: CHECK_STATUS.NOT_CHECKED, passed: false, reason });
  if (typeof runLint === 'function') {
    try {
      const res = await runLint({ sandboxDir: sandboxRoot, files, timeoutMs });
      if (!res || res.status === CHECK_STATUS.NOT_CHECKED) return nc((res && res.reason) || 'Linter was not checked');
      const passed = res.status === CHECK_STATUS.PASSED || res.passed === true;
      return { status: passed ? CHECK_STATUS.PASSED : CHECK_STATUS.FAILED, passed, reason: passed ? null : (res.reason || 'Lint failed') };
    } catch (err) { return { status: CHECK_STATUS.FAILED, passed: false, reason: 'Lint execution failed unexpectedly', diagnostic: diagnosticText(err) }; }
  }
  if (files.length === 0) return nc('No lintable (JS/TS) files changed');
  if (!ESLINT_CONFIGS.some((c) => fs.existsSync(path.join(sandboxRoot, c)))) return nc('No linter configured for this repository');
  const bin = path.join(projectRoot, 'node_modules', '.bin', 'eslint');
  if (!fs.existsSync(bin)) return nc('Configured linter (eslint) is not installed');
  return new Promise((resolve) => {
    execFile(bin, ['--no-warn-ignored', ...files], { cwd: sandboxRoot, timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: MAX_BUFFER_BYTES, windowsHide: true }, (err, stdout, stderr) => {
      if (!err) return resolve({ status: CHECK_STATUS.PASSED, passed: true, reason: null });
      const out = scrubLocalPaths(tailOutput([stdout, stderr].filter(Boolean).join('\n')), sandboxRoot);
      resolve({ status: CHECK_STATUS.FAILED, passed: false, reason: `Lint failed: ${out.slice(0, 500)}` });
    });
  });
}

function buildProofResult({ moduleId, ruleId, targetFile, patchedFiles, ruleCheck, testCheck, parseCheck, lintCheck, securityCheck, overrideReason, vmMode }) {
  const parseC = parseCheck || { status: CHECK_STATUS.NOT_CHECKED, reason: 'Syntax check did not execute' };
  const lintC = lintCheck || { status: CHECK_STATUS.NOT_CHECKED, reason: 'Lint did not execute' };
  const secC = securityCheck || { status: CHECK_STATUS.NOT_CHECKED, reason: 'Security screen did not execute' };
  const hardFail = parseC.status === CHECK_STATUS.FAILED || lintC.status === CHECK_STATUS.FAILED || secC.status === CHECK_STATUS.FAILED || secC.status === CHECK_STATUS.NOT_CHECKED;
  const proven = !overrideReason && !hardFail && ruleCheck.status === CHECK_STATUS.PASSED && testCheck.status === CHECK_STATUS.PASSED;
  const reasons = overrideReason ? [overrideReason] : [parseC.status === CHECK_STATUS.FAILED ? `Syntax check failed: ${parseC.reason}` : '', lintC.status === CHECK_STATUS.FAILED ? lintC.reason : '', ruleCheck.status !== CHECK_STATUS.PASSED ? (ruleCheck.reason || `Rule re-run ${ruleCheck.status}`) : '', testCheck.status !== CHECK_STATUS.PASSED ? (testCheck.reason || `Test suite ${testCheck.status}`) : ''].filter(Boolean);
  if (!overrideReason && secC.status !== CHECK_STATUS.PASSED) reasons.unshift(secC.reason || `Security screen ${secC.status}`);
  const proof = { proven, status: proven ? PROOF_STATUS.PROVEN : PROOF_STATUS.NOT_PROVEN, withhold: !proven, reason: proven ? null : reasons.join('; '), moduleId: moduleId || null, ruleId: ruleId || null, targetFile: targetFile ? normRelPath(targetFile) : null, patchedFiles: patchedFiles || [], ruleCheck, testCheck, parseCheck: parseC, lintCheck: lintC, securityCheck: secC };
  // Only the isolated-VM path may open a PR without a test result, and only when
  // nothing else failed; a failing test is never openable.
  proof.testsNotChecked = Boolean(vmMode && !proven && !overrideReason && !hardFail && ruleCheck.status === CHECK_STATUS.PASSED && testCheck.status === CHECK_STATUS.NOT_CHECKED && testCheck.noTier === true);
  proof.vm = (testCheck && testCheck.vm) || null;
  proof.evidenceMarkdown = formatFixProofMarkdown(proof);
  return proof;
}

async function proveFix(options = {}) {
  const { projectRoot, patches, moduleId, ruleId, targetFile, testCommand, runModuleCheck, runTestCommand, runLint, timeoutMs, requireMicroVm, microvm, screenPatch, screenTimeoutMs } = options || {};
  const vmMode = requireMicroVm === true;
  const boundedTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.floor(timeoutMs) : DEFAULT_TIMEOUT_MS;
  const ruleCheck0 = { status: CHECK_STATUS.NOT_CHECKED, passed: false, moduleId: moduleId || null, ruleId: ruleId || null, targetFile: targetFile ? normRelPath(targetFile) : null, originalFindingGone: null, remainingMatches: [], newBlockingFindings: [], reason: 'Rule re-run did not execute' };
  const testCheck0 = { status: CHECK_STATUS.NOT_CHECKED, passed: false, command: cmdLabelOf(testCommand), exitCode: null, timedOut: false, counts: null, output: '', reason: 'Test suite did not execute' };
  if (typeof projectRoot !== 'string' || !projectRoot.trim()) return buildProofResult({ moduleId, ruleId, targetFile, patchedFiles: [], ruleCheck: ruleCheck0, testCheck: testCheck0, overrideReason: 'Invalid projectRoot supplied to fix proof gate' });
  const sandbox = copyTreeForSandbox(projectRoot, { prefix: 'gt-fix-proof-' });
  if (sandbox.error) return buildProofResult({ moduleId, ruleId, targetFile, patchedFiles: [], ruleCheck: ruleCheck0, testCheck: testCheck0, overrideReason: 'Could not create an isolated sandbox copy of the project' });
  try {
    const sandboxRoot = fs.realpathSync(sandbox.dir);
    const applied = applyPatchesInSandbox(sandboxRoot, patches, { screenFn: screenPatch, timeoutMs: screenTimeoutMs });
    if (!applied.ok) return buildProofResult({ moduleId, ruleId, targetFile, patchedFiles: [], ruleCheck: ruleCheck0, testCheck: testCheck0, securityCheck: applied.securityCheck, overrideReason: applied.reason });
    const parseCheck = checkPatchSyntax(patches.map((p) => ({ file: normRelPath(p.file ?? p.path), content: p.content ?? p.fixed })));
    if (parseCheck.status === CHECK_STATUS.FAILED) {
      return buildProofResult({ moduleId, ruleId, targetFile, patchedFiles: applied.patchedFiles, ruleCheck: ruleCheck0, testCheck: testCheck0, parseCheck, securityCheck: applied.securityCheck, overrideReason: `Syntax check failed: ${parseCheck.reason}` });
    }
    const lintCheck = await runLintStep({ sandboxRoot, projectRoot, patchedFiles: applied.patchedFiles, timeoutMs: boundedTimeout, runLint });
    const ruleCheck = await runRuleStep({ sandboxRoot, projectRoot, moduleId, ruleId, targetFile, patchedFiles: applied.patchedFiles, runModuleCheck });
    const testCheck = vmMode ? await runMicroVmTestStep({ sandboxRoot, testCommand, timeoutMs: boundedTimeout, microvm }) : await runTestStep({ sandboxRoot, testCommand, timeoutMs: boundedTimeout, runTestCommand });
    return buildProofResult({ moduleId, ruleId, targetFile, patchedFiles: applied.patchedFiles, ruleCheck, testCheck, parseCheck, lintCheck, securityCheck: applied.securityCheck, vmMode });
  } finally {
    removeTree(sandbox.dir);
  }
}

function gateFixProposal(proposal, proof) {
  const evidenceMarkdown = proof && typeof proof.evidenceMarkdown === 'string' ? proof.evidenceMarkdown : formatFixProofMarkdown(proof);
  if (proof && proof.proven === true && proof.status === PROOF_STATUS.PROVEN && proof.withhold === false) {
    const baseBody = String((proposal && (proposal.prBody ?? proposal.body)) || '').trim();
    const prBody = baseBody ? (baseBody.includes(evidenceMarkdown) ? baseBody : `${baseBody}\n\n${evidenceMarkdown}`) : evidenceMarkdown;
    return { allowed: true, prBody };
  }
  // GT-C.32: no compute tier -> the PR may open, stating plainly that no tests ran.
  if (proof && proof.testsNotChecked === true && proof.proven === false) {
    const baseBody = String((proposal && (proposal.prBody ?? proposal.body)) || '').trim();
    return { allowed: true, testsNotChecked: true, prBody: baseBody ? `${baseBody}\n\n${evidenceMarkdown}` : evidenceMarkdown };
  }
  return { allowed: false, withheld: true, status: 'not_proven', reason: (proof && proof.reason) || 'Fix was not proven by rule and test re-run', evidenceMarkdown };
}

function proveFixInMicroVm(options) {
  return proveFix({ ...(options || {}), requireMicroVm: true });
}

module.exports = { PROOF_STATUS, CHECK_STATUS, proveFix, proveFixInMicroVm, formatFixProofMarkdown, gateFixProposal };
