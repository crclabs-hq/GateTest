#!/usr/bin/env node
'use strict';

/**
 * GT-D.13: Bitbucket Pipe entrypoint for GateTest.
 * Runs the GateTest CLI via execFileSync (zero shell interpolation), formats a
 * three-state-honest Bitbucket Code Insights report + annotations via
 * src/reporters/bitbucket-reporter.js, optionally publishes to the Bitbucket
 * Code Insights API/proxy, and exits fail-closed.
 *
 * Proprietary — All rights reserved (GateTest Limited).
 */

const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const DEFAULT_API_BASE_URL = 'http://host.docker.internal:29418';
const ANNOTATION_BATCH_SIZE = 100;
const API_TIMEOUT_MS = 15000;
const MAX_CLI_BUFFER = 50 * 1024 * 1024;

const SUITE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const MODULE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const REPORT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/;
const COMMIT_RE = /^[0-9a-fA-F]{7,64}$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;

function isUnsafePathSegment(segment) {
  return !segment || segment === '.' || segment === '..' || segment.includes('..');
}

function isBlockedIpLiteral(bareHost) {
  if (bareHost === '0.0.0.0' || bareHost === '::') return true;
  if (bareHost.startsWith('::ffff:')) return true;
  if (net.isIPv4(bareHost)) {
    if (bareHost === '127.0.0.1') return false;
    const [a, b] = bareHost.split('.').map(Number);
    return a === 0 || a === 10 || a === 127
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(bareHost)) {
    if (bareHost === '::1') return false;
    return /^fe[89ab][0-9a-f]?:/i.test(bareHost) || /^f[cd][0-9a-f]{2}:/i.test(bareHost) || /^ff[0-9a-f]{2}:/i.test(bareHost);
  }
  return false;
}

function loadBitbucketReporter() {
  const localPath = path.resolve(__dirname, '../../../src/reporters/bitbucket-reporter.js');
  if (fs.existsSync(localPath)) return require(localPath);
  return require('@gatetest/cli/src/reporters/bitbucket-reporter');
}

function resolveCliPath(env) {
  const explicit = env && typeof env.GATETEST_CLI_PATH === 'string' ? env.GATETEST_CLI_PATH.trim() : '';
  if (explicit) {
    if (explicit.includes('\0') || !fs.existsSync(explicit)) {
      throw new Error(`Configured GATETEST_CLI_PATH does not exist: ${explicit}`);
    }
    return path.resolve(explicit);
  }
  const localCli = path.resolve(__dirname, '../../../bin/gatetest.js');
  if (fs.existsSync(localCli)) return localCli;
  return require.resolve('@gatetest/cli/bin/gatetest.js');
}

function parseBoolEnv(raw, defaultValue, name) {
  if (raw == null || String(raw).trim() === '') return defaultValue;
  const v = String(raw).trim().toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new Error(`Invalid boolean for ${name}: "${raw}" (expected true|false)`);
}

function parseMaxAnnotations(raw) {
  if (raw == null || String(raw).trim() === '') return 100;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 0 || n > 1000) {
    throw new Error(`Invalid MAX_ANNOTATIONS: "${raw}" (expected integer 0..1000)`);
  }
  return n;
}

function validateApiBaseUrl(raw, hasAccessToken = false) {
  const candidate = raw && String(raw).trim() ? String(raw).trim() : DEFAULT_API_BASE_URL;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch (err) {
    throw new Error(`Invalid API_BASE_URL: ${err.message}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`API_BASE_URL must use http or https protocol (got ${parsed.protocol})`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('API_BASE_URL must not embed credentials; pass BITBUCKET_ACCESS_TOKEN instead');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('API_BASE_URL must not include query string or fragment');
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isBlockedIpLiteral(bareHost)) {
    throw new Error(`API_BASE_URL host is blocked (private/link-local/metadata/unspecified IP): ${bareHost}`);
  }
  const isBitbucketProxy = bareHost === 'host.docker.internal' && parsed.port === '29418';
  const isLoopback = bareHost === '127.0.0.1' || bareHost === 'localhost' || bareHost === '::1';
  if (parsed.protocol === 'http:') {
    if (!isBitbucketProxy && !isLoopback) {
      throw new Error(`API_BASE_URL must use https for remote host "${bareHost}"`);
    }
    if (hasAccessToken) {
      throw new Error('BITBUCKET_ACCESS_TOKEN requires an https API_BASE_URL (cleartext http forbidden)');
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

function validateConfig(env, cwd) {
  const rawTarget = env.TARGET_PATH != null && String(env.TARGET_PATH).trim() !== ''
    ? String(env.TARGET_PATH).trim()
    : '.';
  if (rawTarget.includes('\0')) {
    throw new Error('TARGET_PATH contains invalid NUL byte');
  }
  const targetPath = path.resolve(cwd, rawTarget);
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (err) {
    throw new Error(`TARGET_PATH does not exist or is unreadable: ${targetPath} (${err.code || err.message})`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`TARGET_PATH must be a directory: ${targetPath}`);
  }

  const rawModules = env.MODULES != null ? String(env.MODULES).trim() : '';
  const modules = rawModules
    ? rawModules.split(',').map((m) => m.trim()).filter(Boolean)
    : [];
  for (const mod of modules) {
    if (!MODULE_RE.test(mod)) throw new Error(`Invalid module name in MODULES: "${mod}"`);
  }

  const suite = env.SUITE != null && String(env.SUITE).trim() !== ''
    ? String(env.SUITE).trim()
    : 'quick';
  if (!modules.length && !SUITE_RE.test(suite)) {
    throw new Error(`Invalid SUITE name: "${suite}"`);
  }

  const reportId = env.REPORT_ID != null && String(env.REPORT_ID).trim() !== ''
    ? String(env.REPORT_ID).trim()
    : 'gatetest-gate';
  if (!REPORT_ID_RE.test(reportId) || isUnsafePathSegment(reportId)) {
    throw new Error(`Invalid REPORT_ID: "${reportId}"`);
  }

  const commit = env.BITBUCKET_COMMIT != null ? String(env.BITBUCKET_COMMIT).trim() : '';
  const repoFullName = env.BITBUCKET_REPO_FULL_NAME != null ? String(env.BITBUCKET_REPO_FULL_NAME).trim() : '';
  if (commit && !COMMIT_RE.test(commit)) {
    throw new Error(`Invalid BITBUCKET_COMMIT format: "${commit}"`);
  }
  if (repoFullName) {
    const parts = repoFullName.split('/');
    if (parts.length !== 2 || !REPO_SEGMENT_RE.test(parts[0]) || !REPO_SEGMENT_RE.test(parts[1])
      || isUnsafePathSegment(parts[0]) || isUnsafePathSegment(parts[1])) {
      throw new Error(`Invalid BITBUCKET_REPO_FULL_NAME format: "${repoFullName}"`);
    }
  }

  const outputPathRaw = env.REPORT_OUTPUT_PATH != null ? String(env.REPORT_OUTPUT_PATH).trim() : '';
  if (outputPathRaw.includes('\0')) {
    throw new Error('REPORT_OUTPUT_PATH contains invalid NUL byte');
  }

  const accessToken = env.BITBUCKET_ACCESS_TOKEN != null ? String(env.BITBUCKET_ACCESS_TOKEN).trim() : '';

  return {
    targetPath,
    suite,
    modules,
    failOnBlock: parseBoolEnv(env.FAIL_ON_BLOCK, true, 'FAIL_ON_BLOCK'),
    failOnNotChecked: parseBoolEnv(env.FAIL_ON_NOT_CHECKED, true, 'FAIL_ON_NOT_CHECKED'),
    reportId,
    maxAnnotations: parseMaxAnnotations(env.MAX_ANNOTATIONS),
    reportUrl: env.REPORT_URL != null ? String(env.REPORT_URL).trim() : '',
    outputPath: outputPathRaw ? path.resolve(cwd, outputPathRaw) : '',
    apiBaseUrl: validateApiBaseUrl(env.API_BASE_URL, Boolean(accessToken)),
    commit,
    repoFullName,
    accessToken,
    outputFormat: env.PIPE_OUTPUT_FORMAT != null ? String(env.PIPE_OUTPUT_FORMAT).trim().toLowerCase() : 'text',
  };
}

function sanitizeAnnotationPath(rawPath) {
  return String(rawPath || '')
    .replace(/[\0\r\n\t]+/g, '')
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .trim();
}

function fromCliJsonOutput(cliJson, reportUrl) {
  if (!cliJson || typeof cliJson !== 'object' || Array.isArray(cliJson)) return null;
  if (!Array.isArray(cliJson.issues)) return null;

  const findings = cliJson.issues.map((issue) => {
    const blocking = issue && issue.blocking === true;
    const rawSev = String(issue && issue.severity || '').toLowerCase();
    const severity = blocking ? 'high' : (rawSev === 'error' ? 'high' : (rawSev === 'warning' ? 'medium' : 'low'));
    return {
      ruleId: String((issue && (issue.ruleId || issue.id || issue.module)) || 'gatetest'),
      severity,
      file: sanitizeAnnotationPath(issue && issue.file),
      line: Number.isInteger(issue && issue.line) && issue.line >= 1 ? issue.line : 1,
      message: String((issue && (issue.message || issue.suggestion || issue.ruleId || issue.id)) || 'GateTest finding'),
      blocking,
    };
  });

  const counts = cliJson.counts && typeof cliJson.counts === 'object' ? cliJson.counts : {};
  const blockingCount = typeof counts.blocking === 'number'
    ? counts.blocking
    : findings.filter((f) => f.blocking).length;
  const warningCount = typeof counts.warnings === 'number'
    ? counts.warnings
    : findings.filter((f) => !f.blocking).length;

  const notCheckedList = Array.isArray(cliJson.notChecked) ? cliJson.notChecked : [];
  const notCheckedModules = Array.isArray(cliJson.notCheckedModules) ? cliJson.notCheckedModules : [];
  const unparsedFromList = notCheckedList.filter((item) => {
    const text = JSON.stringify(item || '');
    return /unparsed|parse-error|parser_unavailable/i.test(text);
  }).length;
  const explicitUnparsed = Array.isArray(cliJson.unparsedFiles)
    ? cliJson.unparsedFiles.length
    : (typeof cliJson.unparsedFiles === 'number' && Number.isFinite(cliJson.unparsedFiles) ? cliJson.unparsedFiles : 0);

  const notCheckedCount = notCheckedList.length + notCheckedModules.length
    + (cliJson.nothingChecked === true || Boolean(cliJson.interrupted) || cliJson.budgetLimited === true ? 1 : 0);

  const rawGate = String(cliJson.gateStatus || '').trim().toUpperCase();
  let gateStatus = rawGate;
  if (rawGate === 'PARTIAL' || rawGate === 'NOT_CHECKED' || rawGate === 'REPORT_ONLY') {
    gateStatus = 'NOT CHECKED';
  }

  return {
    gateStatus,
    blockingCount,
    warningCount,
    notCheckedCount,
    unparsedFiles: explicitUnparsed + unparsedFromList,
    findings,
    ...(reportUrl ? { reportUrl } : {}),
  };
}

function executeGateTestCli(cliPath, cfg, env) {
  const argv = [cliPath];
  if (cfg.modules.length > 0) {
    argv.push('--module', cfg.modules.join(','));
  } else {
    argv.push('--suite', cfg.suite);
  }
  argv.push('--format', 'json', '--no-artifacts', '--project', cfg.targetPath);

  const childEnv = {
    ...env,
    GATETEST_NO_TELEMETRY: '1',
  };

  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  try {
    stdout = execFileSync(process.execPath, argv, {
      encoding: 'utf8',
      shell: false,
      maxBuffer: MAX_CLI_BUFFER,
      env: childEnv,
    });
  } catch (err) {
    if (err && err.code && err.status == null) {
      return { ok: false, exitCode: 2, stdout: '', stderr: err.message, error: `Failed to execute GateTest CLI: ${err.message}` };
    }
    exitCode = typeof err.status === 'number' ? err.status : 2;
    stdout = err && err.stdout ? String(err.stdout) : '';
    stderr = err && err.stderr ? String(err.stderr) : '';
  }

  const trimmed = stdout.trim();
  if (!trimmed) {
    return {
      ok: false,
      exitCode: exitCode || 2,
      stdout,
      stderr,
      error: `GateTest CLI produced no JSON output (exit ${exitCode})${stderr ? `: ${stderr.trim().slice(0, 300)}` : ''}`,
    };
  }

  try {
    return { ok: true, exitCode, cliJson: JSON.parse(trimmed), stderr };
  } catch (err) {
    return {
      ok: false,
      exitCode: exitCode || 2,
      stdout,
      stderr,
      error: `GateTest CLI output was not valid JSON: ${err.message}`,
    };
  }
}

async function publishBitbucketCodeInsights(payload, cfg, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('HTTP fetch implementation unavailable in this Node runtime');
  }
  const parts = String(cfg.repoFullName || '').split('/');
  if (parts.length !== 2 || isUnsafePathSegment(parts[0]) || isUnsafePathSegment(parts[1]) || isUnsafePathSegment(cfg.reportId)) {
    throw new Error('Refusing Bitbucket Code Insights publish with unsafe repository or report path segment');
  }
  const [workspace, repoSlug] = parts;
  const reportBase = `${cfg.apiBaseUrl}/2.0/repositories/${encodeURIComponent(workspace)}/${encodeURIComponent(repoSlug)}/commit/${encodeURIComponent(cfg.commit)}/reports/${encodeURIComponent(cfg.reportId)}`;

  const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
  if (cfg.accessToken) headers.Authorization = `Bearer ${cfg.accessToken}`;

  const reportRes = await doFetch(reportBase, {
    method: 'PUT',
    headers,
    body: JSON.stringify(payload.report),
    redirect: 'error',
    signal: AbortSignal.timeout(API_TIMEOUT_MS),
  });
  if (!reportRes || !reportRes.ok) {
    const status = reportRes ? reportRes.status : 'no-response';
    throw new Error(`Bitbucket Code Insights report PUT failed with HTTP ${status}`);
  }

  let uploadedAnnotations = 0;
  for (let i = 0; i < payload.annotations.length; i += ANNOTATION_BATCH_SIZE) {
    const batch = payload.annotations.slice(i, i + ANNOTATION_BATCH_SIZE);
    const annRes = await doFetch(`${reportBase}/annotations`, {
      method: 'POST',
      headers,
      body: JSON.stringify(batch),
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!annRes || !annRes.ok) {
      const status = annRes ? annRes.status : 'no-response';
      throw new Error(`Bitbucket Code Insights annotations POST failed with HTTP ${status}`);
    }
    uploadedAnnotations += batch.length;
  }

  return { uploaded: true, reportUrl: reportBase, uploadedAnnotations };
}

function safeWriteReportOutput(outputPath, payload, stderrStream) {
  if (!outputPath) return null;
  try {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return null;
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    stderrStream.write(`GateTest NOT CHECKED: Failed to write report output to ${outputPath}: ${msg}\n`);
    return msg;
  }
}

async function runBitbucketPipe(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const stdoutStream = options.stdout || process.stdout;
  const stderrStream = options.stderr || process.stderr;
  const { buildBitbucketCodeInsights } = loadBitbucketReporter();

  let cfg;
  try {
    cfg = validateConfig(env, cwd);
  } catch (err) {
    const payload = buildBitbucketCodeInsights({
      gateStatus: 'NOT CHECKED',
      blockingCount: 0,
      warningCount: 0,
      notCheckedCount: 1,
      unparsedFiles: 0,
      findings: [],
    });
    stderrStream.write(`GateTest NOT CHECKED: ${err.message}\n`);
    return { exitCode: 2, gateStatus: 'NOT CHECKED', payload, uploaded: false, error: err.message };
  }

  let cliPath;
  try {
    cliPath = resolveCliPath(env);
  } catch (err) {
    const payload = buildBitbucketCodeInsights({
      gateStatus: 'NOT CHECKED',
      blockingCount: 0,
      warningCount: 0,
      notCheckedCount: 1,
      unparsedFiles: 0,
      findings: [],
    }, { reportId: cfg.reportId, maxAnnotations: cfg.maxAnnotations });
    safeWriteReportOutput(cfg.outputPath, payload, stderrStream);
    stderrStream.write(`GateTest NOT CHECKED: ${err.message}\n`);
    return { exitCode: 2, gateStatus: 'NOT CHECKED', payload, uploaded: false, error: err.message };
  }

  const run = executeGateTestCli(cliPath, cfg, env);
  let scanSummary;
  if (!run.ok) {
    scanSummary = {
      gateStatus: 'NOT CHECKED',
      blockingCount: 0,
      warningCount: 0,
      notCheckedCount: 1,
      unparsedFiles: 0,
      findings: [],
      ...(cfg.reportUrl ? { reportUrl: cfg.reportUrl } : {}),
    };
    stderrStream.write(`GateTest NOT CHECKED: ${run.error}\n`);
  } else {
    scanSummary = fromCliJsonOutput(run.cliJson, cfg.reportUrl);
  }

  const payload = buildBitbucketCodeInsights(scanSummary, {
    reportId: cfg.reportId,
    maxAnnotations: cfg.maxAnnotations,
  });
  const writeError = safeWriteReportOutput(cfg.outputPath, payload, stderrStream);

  let uploadResult = { uploaded: false };
  let uploadError = null;
  if (!writeError && cfg.commit && cfg.repoFullName) {
    try {
      uploadResult = await publishBitbucketCodeInsights(payload, cfg, options.fetchImpl);
    } catch (err) {
      uploadError = err && err.message ? err.message : String(err);
      stderrStream.write(`GateTest NOT CHECKED: Bitbucket Code Insights publish failed: ${uploadError}\n`);
    }
  }

  const ioError = writeError || uploadError;
  let exitCode = 0;
  if (payload.gateStatus === 'BLOCKED') {
    exitCode = cfg.failOnBlock ? 1 : (ioError && cfg.failOnNotChecked ? 2 : 0);
  } else if (payload.gateStatus === 'NOT CHECKED' || ioError) {
    exitCode = cfg.failOnNotChecked || Boolean(writeError) ? 2 : 0;
  }

  if (cfg.outputFormat === 'json') {
    stdoutStream.write(`${JSON.stringify(payload, null, 2)}\n`);
  } else {
    stdoutStream.write(`${payload.report.details}\n`);
  }

  return {
    exitCode,
    gateStatus: ioError && payload.gateStatus === 'PASSED' ? 'NOT CHECKED' : payload.gateStatus,
    payload,
    uploaded: uploadResult.uploaded === true,
    uploadError,
    writeError,
  };
}

if (require.main === module) {
  runBitbucketPipe()
    .then((res) => { process.exit(res.exitCode); })
    .catch((err) => {
      process.stderr.write(`GateTest NOT CHECKED: ${err && err.message ? err.message : String(err)}\n`);
      process.exit(2);
    });
}

module.exports = {
  runBitbucketPipe,
  validateConfig,
  validateApiBaseUrl,
  fromCliJsonOutput,
  publishBitbucketCodeInsights,
  sanitizeAnnotationPath,
};
