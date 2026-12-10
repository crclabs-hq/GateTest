'use strict';

/**
 * "We ran your tests for you" (GT-C.34): a repository with no CI config gets its
 * test suite run in an isolated microVM job, metered per started minute.
 * Pure functions only: nothing here executes customer code or touches the host.
 * Jobs are built through microvm-job-contract.js; never run on the production host.
 */

const { buildMicroVmScanJobSpec, verifyMicroVmDispatchResult, TIER_PROFILES } = require('./microvm-job-contract');

const SUITE = 'test-run';
const LEDGER_TABLE = 'no_ci_test_run_ledger';
const DEFAULT_NPM_TEST = 'echo "Error: no test specified"';
const MAX_COMMAND_LENGTH = 256;

// Exact root-level CI files and root-level CI directories (matched as path segments).
const CI_ROOT_FILES = new Set(['.gitlab-ci.yml', '.gitlab-ci.yaml', 'jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml']);
const CI_ROOT_DIRS = [['.github', 'workflows'], ['.gluecron', 'workflows'], ['.merjax', 'workflows'], ['.circleci'], ['.buildkite']]; // retired-ok: compatibility name (.gluecron/workflows still read by Merjax)
const WORKFLOW_DIRS = new Set(['workflows']);

function segmentsOf(p) {
  return String(p).replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
}

function isCiPath(segs) {
  if (segs.length === 1) return CI_ROOT_FILES.has(segs[0].toLowerCase());
  return CI_ROOT_DIRS.some((dir) => {
    if (segs.length <= dir.length) return false;
    if (!dir.every((d, i) => segs[i] === d)) return false;
    // workflow dirs only count when the file is a workflow definition
    if (WORKFLOW_DIRS.has(dir[dir.length - 1])) return /\.ya?ml$/i.test(segs[segs.length - 1]);
    return true;
  });
}

/** detectNoCi(files) -> { hasCi, matched }. `files` are repo-relative paths. */
function detectNoCi(files) {
  if (!Array.isArray(files)) return { ok: false, hasCi: null, matched: [], reason: 'file list unavailable' };
  const matched = files.filter((f) => isCiPath(segmentsOf(f)));
  return { ok: true, hasCi: matched.length > 0, matched };
}

/** pickTestCommand(files, readFile) -> command string or null. Mirrors test-runner.js detection. */
function pickTestCommand(files, readFile) {
  const roots = new Set((files || []).map((f) => segmentsOf(f)).filter((s) => s.length === 1).map((s) => s[0]));
  if (roots.has('package.json') && typeof readFile === 'function') {
    let pkg = null;
    try { pkg = JSON.parse(readFile('package.json')); } catch { pkg = null; }
    const script = pkg && pkg.scripts && typeof pkg.scripts.test === 'string' ? pkg.scripts.test.trim() : '';
    if (script && script !== DEFAULT_NPM_TEST) return 'npm test';
  }
  if (roots.has('Cargo.toml')) return 'cargo test';
  if (roots.has('go.mod')) return 'go test ./...';
  if (roots.has('pytest.ini') || roots.has('pyproject.toml') || roots.has('setup.cfg')) return 'python -m pytest -q';
  if (roots.has('Gemfile')) return 'bundle exec rspec';
  return null;
}

function notChecked(reason) {
  return { ok: false, status: 'NOT CHECKED', reason, job: null };
}

/**
 * buildNoCiTestRunRequest(input) -> { ok, status, reason, job }
 *  - repo has CI            -> status SKIPPED (not applicable), no job
 *  - no compute tier        -> NOT CHECKED, never a pass
 *  - no test command found  -> NOT CHECKED
 *  - otherwise              -> status QUEUED with a contract-validated job spec
 */
function buildNoCiTestRunRequest(input) {
  const i = input || {};
  const ci = detectNoCi(i.files);
  if (!ci.ok) return notChecked(ci.reason);
  if (ci.hasCi) return { ok: true, status: 'SKIPPED', reason: `CI config present (${ci.matched[0]})`, job: null };
  if (typeof i.computeTier !== 'string' || !Object.prototype.hasOwnProperty.call(TIER_PROFILES, i.computeTier)) {
    return notChecked('no compute tier configured for isolated test runs');
  }
  const command = pickTestCommand(i.files, i.readFile);
  if (!command || command.length > MAX_COMMAND_LENGTH) return notChecked('no test command detected for this repository');
  const built = buildMicroVmScanJobSpec({
    scanId: i.scanId, tenantId: i.tenantId, snapshotSha256: i.snapshotSha256, snapshotUri: i.snapshotUri,
    suite: SUITE, tier: i.computeTier, networkPolicy: 'none',
    env: { GATETEST_NO_TELEMETRY: '1', CI: '1', GATETEST_TEST_COMMAND: command },
  });
  if (!built.ok) return notChecked(built.violations.map((v) => v.message).join('; '));
  return { ok: true, status: 'QUEUED', reason: 'no CI config: test run queued in isolated microVM', job: { spec: built.spec, command } };
}

/** buildMeterRecord -> ledger row; billed per started minute (minimum one for a started job). */
function buildMeterRecord(input) {
  const i = input || {};
  const sec = Number(i.durationSeconds);
  const bytes = Number(i.payloadBytes);
  if (!Number.isFinite(sec) || sec < 0 || !Number.isFinite(bytes) || bytes < 0) {
    return { ok: false, status: 'NOT CHECKED', reason: 'duration or payload size not measured', record: null };
  }
  if (typeof i.scanId !== 'string' || typeof i.tenantId !== 'string' || !i.scanId || !i.tenantId) {
    return { ok: false, status: 'NOT CHECKED', reason: 'scanId and tenantId are required to ledger a run', record: null };
  }
  const durationSeconds = Math.round(sec);
  return {
    ok: true, status: 'PASSED', reason: 'metered',
    record: { scanId: i.scanId, tenantId: i.tenantId, tier: i.tier || null, durationSeconds, payloadBytes: Math.round(bytes), billedMinutes: Math.max(1, Math.ceil(durationSeconds / 60)) },
  };
}

/** Parameterised insert for the ledger (table created by a numbered migration). */
function buildLedgerInsert(record) {
  return {
    text: `INSERT INTO ${LEDGER_TABLE} (scan_id, tenant_id, tier, duration_seconds, payload_bytes, billed_minutes) VALUES ($1, $2, $3, $4, $5, $6)`,
    values: [record.scanId, record.tenantId, record.tier, record.durationSeconds, record.payloadBytes, record.billedMinutes],
  };
}

/** renderTestRunSection(request, dispatch, meter) -> markdown for the PR comment. */
function renderTestRunSection(request, dispatch, meter) {
  const head = '### Test run (no CI detected)';
  if (!request || request.status === 'SKIPPED') return '';
  if (!request.ok) return `${head}\n\nNOT CHECKED: ${request.reason}`;
  if (!dispatch) return `${head}\n\nNOT CHECKED: test run was queued but no result has been reported yet`;
  const v = verifyMicroVmDispatchResult(dispatch);
  if (!v.ok) return `${head}\n\n${v.status === 'BLOCKED' ? 'NOT CHECKED' : v.status}: ${v.reason}`;
  const p = v.payload;
  const nums = ['total', 'passed', 'failed'].map((k) => p[k]);
  if (!nums.every((n) => Number.isInteger(n) && n >= 0)) return `${head}\n\nNOT CHECKED: result payload carries no test counts`;
  const [total, passed, failed] = nums;
  const verdict = total === 0 ? 'NOT CHECKED: the command ran zero tests' : (failed > 0 ? 'BLOCKED' : 'PASSED');
  const lines = [head, '', `${verdict}. \`${request.job.command}\`: ${passed}/${total} passed, ${failed} failed.`];
  if (meter && meter.ok) lines.push('', `Ran in an isolated microVM, ${meter.record.durationSeconds}s, ${meter.record.payloadBytes} bytes, billed ${meter.record.billedMinutes} min.`);
  return lines.join('\n');
}

module.exports = { SUITE, LEDGER_TABLE, detectNoCi, pickTestCommand, buildNoCiTestRunRequest, buildMeterRecord, buildLedgerInsert, renderTestRunSection };
