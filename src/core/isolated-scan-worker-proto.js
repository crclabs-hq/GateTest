'use strict';
/**
 * ADR-010 Stage 1 — Isolated Scan Worker Protocol & Privilege-Drop Contract (GT-F.115).
 * Pure fail-closed helpers: mode resolution, spawn spec + env sanitization, and result parsing.
 */

const fs = require('fs');
const path = require('path');
const { hostedScanEnv } = require('./hosted-mode');

const PROTOCOL_VERSION = 1;
const WORKER_MODE_KEY = 'GATETEST_SCAN_WORKER';
const WORKER_MODES = Object.freeze(['in-process', 'separate']);
const ALLOWED_SUITES = Object.freeze(['quick', 'full', 'security', 'deterministic', 'smart']);
const VALID_RESULT_STATUSES = Object.freeze(['PASSED', 'BLOCKED', 'NOT CHECKED']);
const FORBIDDEN_JSON_KEYS = Object.freeze(['__proto__', 'constructor', 'prototype']);

const DEFAULT_TIMEOUT_MS = 120000;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 300000;
const DEFAULT_HEAP_MB = 512;
const MIN_HEAP_MB = 128;
const MAX_HEAP_MB = 2048;
const MAX_UID_GID = 2147483647;
const MAX_RESULT_BYTES = 8 * 1024 * 1024;
const SCAN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_CLI_ENTRY = path.resolve(__dirname, '..', '..', 'bin', 'gatetest.js');

const FORBIDDEN_ENV_PATTERNS = Object.freeze([
  /^DATABASE_URL$/i, /^PG(?:HOST|PORT|USER|PASSWORD|DATABASE|PASSFILE|SSLMODE|URI)$/i,
  /^STRIPE_/i, /_SECRET(?:_KEY)?$/i, /_TOKEN$/i, /_API_KEY$/i,
  /(?:PRIVATE_KEY|MASTER_KEY|PASSWORD|PASSWD|CREDENTIAL)/i,
  /^NODE_OPTIONS$/i, /^GIT_/i, /^LD_(?:PRELOAD|LIBRARY_PATH)$/i, /^DYLD_/i,
  /^SSH_AUTH_SOCK$/i, /^NPM_CONFIG_/i,
]);

function resolveScanWorkerMode(envMap = {}) {
  if (envMap === null || envMap === undefined) {
    return { ok: true, status: 'PASSED', mode: 'in-process', isolated: false, reason: null };
  }
  if (typeof envMap !== 'object' || Array.isArray(envMap)) {
    return { ok: false, status: 'BLOCKED', mode: null, isolated: false, reason: 'invalid_worker_mode' };
  }
  const raw = Object.prototype.hasOwnProperty.call(envMap, WORKER_MODE_KEY) ? envMap[WORKER_MODE_KEY] : undefined;
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    return { ok: true, status: 'PASSED', mode: 'in-process', isolated: false, reason: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, status: 'BLOCKED', mode: null, isolated: false, reason: 'invalid_worker_mode' };
  }
  const normalized = raw.trim();
  if (!WORKER_MODES.includes(normalized)) {
    return { ok: false, status: 'BLOCKED', mode: null, isolated: false, reason: 'invalid_worker_mode' };
  }
  return { ok: true, status: 'PASSED', mode: normalized, isolated: normalized === 'separate', reason: null };
}

function hasUnsafePathSyntax(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '' || rawPath.includes('\0')) return true;
  if (!path.isAbsolute(rawPath)) return true;
  return rawPath.split(/[\\/]+/).includes('..');
}

function canonicalizePath(rawPath) {
  const suffix = [];
  let cursor = path.resolve(rawPath);
  while (true) {
    try {
      const realBase = fs.realpathSync(cursor);
      return suffix.length ? path.join(realBase, ...suffix.reverse()) : realBase;
    } catch (err) {
      const parent = path.dirname(cursor);
      if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') || parent === cursor) return null;
      suffix.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function isPathInside(parentDir, childPath) {
  const rel = path.relative(parentDir, childPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function findForbiddenEnvKeys(envMap) {
  if (!envMap || typeof envMap !== 'object') return [];
  return Object.keys(envMap).filter((k) => FORBIDDEN_ENV_PATTERNS.some((re) => re.test(k))).sort();
}

function validatePrivilegeDrop(workerUid, workerGid, violations) {
  if (workerUid === 0) violations.push('root_uid_forbidden');
  else if (!Number.isInteger(workerUid) || workerUid < 1 || workerUid > MAX_UID_GID) violations.push('invalid_worker_uid');
  if (workerGid === 0) violations.push('root_gid_forbidden');
  else if (!Number.isInteger(workerGid) || workerGid < 1 || workerGid > MAX_UID_GID) violations.push('invalid_worker_gid');
}

function validateWorkerPaths({ workspaceDir, outputFile, workerHomeDir, workerTmpDir, scanId }, violations) {
  const ws = hasUnsafePathSyntax(workspaceDir) ? null : canonicalizePath(workspaceDir);
  const out = hasUnsafePathSyntax(outputFile) ? null : canonicalizePath(outputFile);
  if (!ws || ws === path.parse(ws).root) violations.push('invalid_workspace_dir');
  if (!out) violations.push('invalid_output_file');
  if (ws && out && isPathInside(ws, out)) violations.push('output_inside_workspace');

  const baseDir = out ? path.dirname(out) : null;
  const safeId = SCAN_ID_RE.test(String(scanId || '')) ? scanId : 'worker';
  const rawHome = workerHomeDir || (baseDir ? path.join(baseDir, `.gt-home-${safeId}`) : '');
  const rawTmp = workerTmpDir || (baseDir ? path.join(baseDir, `.gt-tmp-${safeId}`) : '');
  const home = rawHome && !hasUnsafePathSyntax(rawHome) ? canonicalizePath(rawHome) : null;
  const tmp = rawTmp && !hasUnsafePathSyntax(rawTmp) ? canonicalizePath(rawTmp) : null;
  if (workerHomeDir && (!home || (ws && isPathInside(ws, home)))) violations.push('worker_home_inside_workspace');
  if (workerTmpDir && (!tmp || (ws && isPathInside(ws, tmp)))) violations.push('worker_tmp_inside_workspace');
  return { workspaceDir: ws, outputFile: out, homeDir: home, tmpDir: tmp };
}

function buildSanitizedWorkerEnv(baseEnv, extraEnv, scanId, paths, violations) {
  const validExtra = extraEnv && typeof extraEnv === 'object' && !Array.isArray(extraEnv) ? extraEnv : {};
  const extra = {
    NODE_ENV: 'production',
    GATETEST_NO_TELEMETRY: '1',
    GATETEST_OFFLINE: '1',
    GATETEST_HOSTED: '1',
    ...(typeof scanId === 'string' && SCAN_ID_RE.test(scanId) ? { GATETEST_SCAN_ID: scanId } : {}),
    ...validExtra,
  };
  const workerEnv = hostedScanEnv(baseEnv, {
    home: paths.homeDir || '',
    tmp: paths.tmpDir || paths.homeDir || '',
    extra,
  });
  for (const key of findForbiddenEnvKeys(workerEnv)) violations.push(`forbidden_env_key:${key}`);
  return workerEnv;
}

function buildIsolatedWorkerSpawnSpec(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const {
    scanId, workspaceDir, outputFile, suite = 'quick', baseEnv = {}, workerUid, workerGid,
    timeoutMs = DEFAULT_TIMEOUT_MS, maxOldSpaceSizeMb = DEFAULT_HEAP_MB,
    workerHomeDir, workerTmpDir, extraEnv = {}, nodeBinary = process.execPath, cliEntry = DEFAULT_CLI_ENTRY,
  } = opts;

  const violations = [];
  if (typeof scanId !== 'string' || !SCAN_ID_RE.test(scanId)) violations.push('invalid_scan_id');
  if (typeof suite !== 'string' || !ALLOWED_SUITES.includes(suite)) violations.push('invalid_suite');
  if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_TIMEOUT_MS || timeoutMs > MAX_TIMEOUT_MS) violations.push('invalid_timeout_ms');
  if (!Number.isInteger(maxOldSpaceSizeMb) || maxOldSpaceSizeMb < MIN_HEAP_MB || maxOldSpaceSizeMb > MAX_HEAP_MB) violations.push('invalid_memory_limit');
  validatePrivilegeDrop(workerUid, workerGid, violations);
  const paths = validateWorkerPaths({ workspaceDir, outputFile, workerHomeDir, workerTmpDir, scanId }, violations);
  const workerEnv = buildSanitizedWorkerEnv(baseEnv, extraEnv, scanId, paths, violations);
  if (violations.length > 0) return { ok: false, status: 'BLOCKED', spec: null, violations };

  return {
    ok: true,
    status: 'PASSED',
    spec: {
      protocolVersion: PROTOCOL_VERSION,
      scanId,
      command: nodeBinary,
      args: [
        `--max-old-space-size=${maxOldSpaceSizeMb}`, path.resolve(cliEntry),
        '--project', paths.workspaceDir, '--suite', suite, '--json', '--output', paths.outputFile,
      ],
      options: {
        cwd: paths.workspaceDir, env: workerEnv, uid: workerUid, gid: workerGid,
        timeout: timeoutMs, maxBuffer: MAX_RESULT_BYTES, shell: false, stdio: ['ignore', 'pipe', 'pipe'],
      },
      limits: { timeoutMs, maxOldSpaceSizeMb, maxResultBytes: MAX_RESULT_BYTES },
      paths,
      isolation: { mode: 'separate', privilegeDropped: true, uid: workerUid, gid: workerGid, envSanitized: true },
    },
    violations: [],
  };
}

function hasForbiddenObjectKeys(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 8) return false;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_JSON_KEYS.includes(key)) return true;
    if (hasForbiddenObjectKeys(value[key], depth + 1)) return true;
  }
  return false;
}

function decodeOutputJson(outputJson) {
  if (outputJson === undefined || outputJson === null) return { ok: false, reason: 'missing_output_json' };
  let parsed = outputJson;
  if (typeof outputJson === 'string') {
    if (outputJson.trim() === '') return { ok: false, reason: 'missing_output_json' };
    try { parsed = JSON.parse(outputJson); } catch (err) {
      return { ok: false, reason: `malformed_output_json:${err && err.name ? err.name : 'SyntaxError'}` };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { ok: false, reason: 'malformed_output_json' };
  if (hasForbiddenObjectKeys(parsed)) return { ok: false, reason: 'forbidden_output_key' };
  return { ok: true, value: parsed };
}

function parseIsolatedWorkerResult(input) {
  const notChecked = (reason, exitCode = null, signal = null, summary = null) => ({
    ok: false, status: 'NOT CHECKED', reason, exitCode, signal, summary,
  });
  if (!input || typeof input !== 'object') return notChecked('missing_worker_result');

  const { exitCode = null, signal = null, outputJson, timedOut = false } = input;
  if (timedOut === true) return notChecked('worker_timed_out', exitCode, signal || null);
  if (signal) return notChecked(`worker_killed_by_signal:${String(signal)}`, exitCode, String(signal));
  if (exitCode !== 0 && exitCode !== 1) {
    return notChecked(`unexpected_exit_code:${exitCode === null ? 'null' : String(exitCode)}`, exitCode, null);
  }
  const decoded = decodeOutputJson(outputJson);
  if (!decoded.ok) return notChecked(decoded.reason, exitCode, null);

  const summary = decoded.value;
  const reportedStatus = summary.gateStatus || summary.status;
  if (typeof reportedStatus !== 'string' || !VALID_RESULT_STATUSES.includes(reportedStatus)) {
    return notChecked('invalid_output_status', exitCode, null);
  }
  if (reportedStatus === 'NOT CHECKED') {
    return notChecked(summary.reason || 'worker_reported_not_checked', exitCode, null, summary);
  }
  if (reportedStatus === 'PASSED' && (Number(summary.unparsedFiles) > 0 || Number(summary.notCheckedCount) > 0)) {
    return notChecked('unparsed_files_present', exitCode, null, summary);
  }
  if ((reportedStatus === 'PASSED' && exitCode !== 0) || (reportedStatus === 'BLOCKED' && exitCode !== 1)) {
    return notChecked('exit_code_mismatch', exitCode, null);
  }
  return { ok: true, status: reportedStatus, reason: null, exitCode, signal: null, summary };
}

module.exports = {
  PROTOCOL_VERSION, WORKER_MODE_KEY, WORKER_MODES, ALLOWED_SUITES,
  FORBIDDEN_ENV_PATTERNS, DEFAULT_TIMEOUT_MS, DEFAULT_HEAP_MB,
  resolveScanWorkerMode, findForbiddenEnvKeys, buildIsolatedWorkerSpawnSpec, parseIsolatedWorkerResult,
};
