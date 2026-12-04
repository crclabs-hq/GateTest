'use strict';

/**
 * Plugin Stop hook runner for the No-Slop gate (GT-F.143).
 * Three-state honesty: unentitled/unverifiable -> NOT_CHECKED (allowStop: true, ran: false);
 * entitled clean -> PASSED; entitled blocking -> BLOCKED; entitled crash -> NOT_CHECKED (fail-closed).
 */

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { isSafeRevision } = require('./diff-base');
const { LICENSED_MODULES, NOT_CHECKED_NO_KEY, resolveEntitlements } = require('./licensed-modules');

const NO_SLOP_ENTITLEMENT = LICENSED_MODULES.noSlop;
const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_CLI_PATH = path.resolve(__dirname, '..', '..', 'bin', 'gatetest.js');
const MAX_SHOWN_FINDINGS = 3;

function buildCliArgs({ cliPath, projectRoot, baseRef } = {}) {
  const args = [cliPath || DEFAULT_CLI_PATH, '--suite', 'no-slop', '--diff', '--json', '--no-artifacts'];
  if (typeof projectRoot === 'string' && projectRoot.trim()) args.push('--project', path.resolve(projectRoot));
  if (typeof baseRef === 'string' && baseRef.trim()) {
    const trimmed = baseRef.trim();
    if (!isSafeRevision(trimmed)) throw new Error(`unsafe git baseRef rejected: ${trimmed.slice(0, 64)}`);
    args.push('--since', trimmed);
  }
  return args;
}

function createDefaultEntitlementCheck({ env, fetch, baseUrl } = {}) {
  return async function checkNoSlopEntitlement() {
    const resolved = await resolveEntitlements({ env, fetch, baseUrl });
    if (resolved && resolved.entitlements && resolved.entitlements.has(NO_SLOP_ENTITLEMENT)) {
      return { entitled: true, checked: true };
    }
    if (resolved && resolved.source === 'none') {
      const keyReason = typeof resolved.keyReason === 'string' ? resolved.keyReason : '';
      const reason = resolved.notChecked || keyReason || NOT_CHECKED_NO_KEY;
      return { entitled: false, checked: keyReason === 'key rejected', reason };
    }
    return { entitled: false, checked: true, reason: 'session does not hold the no-slop entitlement' };
  };
}

function execNoSlopDiff({ projectRoot, baseRef, cliPath, env, timeoutMs } = {}) {
  const cwd = projectRoot ? path.resolve(projectRoot) : process.cwd();
  const args = buildCliArgs({ cliPath, projectRoot: cwd, baseRef });
  const timeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
  try {
    const stdout = execFileSync(process.execPath, args, {
      cwd, env: env || process.env, encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true,
    });
    return { exitCode: 0, stdout: String(stdout || ''), stderr: '', error: null };
  } catch (err) {
    const runtimeFail = !err || err.code === 'ETIMEDOUT' || err.killed || Boolean(err.signal) || typeof err.status !== 'number';
    if (runtimeFail) {
      const reason = err && err.code === 'ETIMEDOUT'
        ? `no-slop timed out after ${timeout}ms`
        : (err && err.message ? err.message : 'no-slop execution failed');
      return { exitCode: null, stdout: String((err && err.stdout) || ''), stderr: String((err && err.stderr) || ''), error: reason };
    }
    return { exitCode: err.status, stdout: String(err.stdout || ''), stderr: String(err.stderr || ''), error: null };
  }
}

function parseJsonReport(stdout) {
  const text = typeof stdout === 'string' ? stdout.trim() : '';
  const start = text.indexOf('{');
  if (start === -1) return { ok: false, error: 'no JSON report produced by no-slop runner' };
  try {
    const parsed = JSON.parse(text.slice(start));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'invalid JSON report object from no-slop runner' };
    }
    return { ok: true, report: parsed };
  } catch (err) {
    return { ok: false, error: `unreadable JSON output from no-slop runner: ${err.message}` };
  }
}

function normalizeFinding(item) {
  return {
    id: item.id || null,
    module: item.module || 'noSlop',
    ruleId: item.ruleId || item.rule || 'no-slop',
    severity: item.severity || 'error',
    file: item.file ? String(item.file) : null,
    line: Number.isInteger(item.line) && item.line > 0 ? item.line : null,
    message: item.message ? String(item.message) : 'blocking no-slop finding',
  };
}

function extractBlockingFindings(raw, report) {
  if (Array.isArray(raw.findings)) return raw.findings.filter((f) => f && f.blocking !== false).map(normalizeFinding);
  if (report && Array.isArray(report.issues)) return report.issues.filter((i) => i && i.blocking === true).map(normalizeFinding);
  if (report && Array.isArray(report.findings)) return report.findings.filter((f) => f && f.blocking !== false).map(normalizeFinding);
  return [];
}

function formatBlockedMessage(blockingCount, findings) {
  const plural = blockingCount === 1 ? 'finding' : 'findings';
  if (!findings.length) return `No-Slop gate BLOCKED: ${blockingCount} blocking ${plural} in diff.`;
  const shown = findings.slice(0, MAX_SHOWN_FINDINGS).map((f) => {
    const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''}` : 'diff';
    return `${loc} (${f.ruleId})`;
  });
  const extra = findings.length > MAX_SHOWN_FINDINGS ? `, +${findings.length - MAX_SHOWN_FINDINGS} more` : '';
  return `No-Slop gate BLOCKED: ${blockingCount} blocking ${plural} in diff — ${shown.join(', ')}${extra}.`;
}

function failClosedResult(reason) {
  const clean = typeof reason === 'string' && reason.trim() ? reason.trim() : 'no-slop execution error';
  return {
    allowStop: false, status: 'NOT_CHECKED', ran: true, entitled: true, checked: true,
    blockingCount: 0, findings: [], reason: clean, message: `No-Slop gate NOT CHECKED: ${clean}`,
  };
}

function interpretRunResult(raw) {
  if (!raw || typeof raw !== 'object') return failClosedResult('no-slop runner returned empty result');
  if (raw.error) return failClosedResult(String(raw.error));

  let report = raw.report && typeof raw.report === 'object' ? raw.report : null;
  const hasStructured = Boolean(report) || Array.isArray(raw.findings)
    || typeof raw.blockingCount === 'number' || Boolean(raw.gateStatus);
  if (!hasStructured && typeof raw.stdout === 'string') {
    const parsed = parseJsonReport(raw.stdout);
    if (!parsed.ok) return failClosedResult(parsed.error);
    report = parsed.report;
  }

  const exitCode = typeof raw.exitCode === 'number'
    ? raw.exitCode
    : (report && typeof report.exitCode === 'number' ? report.exitCode : 0);
  const gateStatus = raw.gateStatus || (report && report.gateStatus) || null;
  const findings = extractBlockingFindings(raw, report);
  const reportedCount = typeof raw.blockingCount === 'number'
    ? raw.blockingCount
    : (report && report.counts && typeof report.counts.blocking === 'number' ? report.counts.blocking : findings.length);

  if (gateStatus === 'NOT_CHECKED' || exitCode === 3 || (report && report.nothingChecked === true)) {
    return failClosedResult(raw.reason || (report && report.summary) || 'no-slop suite returned NOT_CHECKED');
  }
  if (findings.length > 0 || reportedCount > 0 || exitCode === 1 || gateStatus === 'BLOCKED') {
    const blockingCount = Math.max(findings.length, reportedCount, 1);
    const message = formatBlockedMessage(blockingCount, findings);
    return {
      allowStop: false, status: 'BLOCKED', ran: true, entitled: true, checked: true,
      blockingCount, findings, reason: message, message,
    };
  }
  if (exitCode !== 0) return failClosedResult(`no-slop runner exited with code ${exitCode}`);

  return {
    allowStop: true, status: 'PASSED', ran: true, entitled: true, checked: true,
    blockingCount: 0, findings: [], reason: null, message: 'No-Slop gate PASSED: 0 blocking findings in diff.',
  };
}

async function evaluateNoSlopStopHook(opts = {}) {
  const checkFn = typeof opts.entitlementCheck === 'function'
    ? opts.entitlementCheck
    : createDefaultEntitlementCheck({ env: opts.env, fetch: opts.fetch, baseUrl: opts.baseUrl });

  let entitlement;
  try {
    entitlement = await checkFn();
  } catch (err) {
    entitlement = { entitled: false, checked: false, reason: err && err.message ? err.message : 'entitlement check failed' };
  }

  const checked = Boolean(entitlement && entitlement.checked === true);
  const entitled = Boolean(entitlement && entitlement.entitled === true);
  if (!checked || !entitled) {
    const fallback = !checked ? 'entitlement could not be verified' : 'no-slop entitlement not active';
    const reason = entitlement && typeof entitlement.reason === 'string' && entitlement.reason.trim()
      ? entitlement.reason.trim()
      : fallback;
    return {
      allowStop: true, status: 'NOT_CHECKED', ran: false, entitled: false, checked,
      blockingCount: 0, findings: [], reason, message: `No-Slop gate NOT CHECKED: ${reason}`,
    };
  }

  const runner = typeof opts.runNoSlopDiff === 'function' ? opts.runNoSlopDiff : execNoSlopDiff;
  try {
    const runResult = await runner({
      projectRoot: opts.projectRoot, baseRef: opts.baseRef, cliPath: opts.cliPath, env: opts.env, timeoutMs: opts.timeoutMs,
    });
    return interpretRunResult(runResult);
  } catch (err) {
    return failClosedResult(err && err.message ? err.message : 'no-slop execution error');
  }
}

module.exports = {
  NO_SLOP_ENTITLEMENT, DEFAULT_TIMEOUT_MS, DEFAULT_CLI_PATH,
  buildCliArgs, createDefaultEntitlementCheck, execNoSlopDiff, interpretRunResult, evaluateNoSlopStopHook,
};
