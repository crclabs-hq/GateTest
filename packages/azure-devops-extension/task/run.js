#!/usr/bin/env node
'use strict';

/**
 * GT-D.13: Azure Pipelines task entrypoint for GateTest.
 * Executes the GateTest CLI via execFileSync (zero shell interpolation),
 * formats VSO-escaped Azure DevOps logging commands via
 * src/reporters/azure-devops-reporter.js, optionally writes and publishes
 * SARIF output, and sets task completion fail-closed.
 *
 * Proprietary — All rights reserved (GateTest Limited).
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const MAX_CLI_BUFFER = 50 * 1024 * 1024;
const SARIF_FILE_NAME = 'gatetest-results.sarif';

const SUITE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const MODULE_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const ARTIFACT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

function isUnsafePathSegment(segment) {
  return !segment || segment === '.' || segment === '..' || segment.includes('..');
}

function loadAzureDevOpsReporter() {
  const localPath = path.resolve(__dirname, '../../../src/reporters/azure-devops-reporter.js');
  if (fs.existsSync(localPath)) return require(localPath);
  return require('@gatetest/cli/src/reporters/azure-devops-reporter');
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

function readInput(env, name) {
  const key = `INPUT_${String(name).toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
  const val = env[key];
  return val == null ? '' : String(val).trim();
}

function parseBoolInput(raw, defaultValue, name) {
  if (!raw) return defaultValue;
  const v = raw.toLowerCase();
  if (v === 'true' || v === '1' || v === 'yes') return true;
  if (v === 'false' || v === '0' || v === 'no') return false;
  throw new Error(`Invalid boolean for ${name}: "${raw}" (expected true|false)`);
}

function validateTaskConfig(env, cwd) {
  const rawTarget = readInput(env, 'targetPath')
    || (env.BUILD_SOURCESDIRECTORY ? String(env.BUILD_SOURCESDIRECTORY).trim() : '')
    || '.';
  if (rawTarget.includes('\0')) {
    throw new Error('targetPath contains invalid NUL byte');
  }
  const targetPath = path.resolve(cwd, rawTarget);
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch (err) {
    throw new Error(`targetPath does not exist or is unreadable: ${targetPath} (${err.code || err.message})`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`targetPath must be a directory: ${targetPath}`);
  }

  const rawModules = readInput(env, 'modules');
  const modules = rawModules
    ? rawModules.split(',').map((m) => m.trim()).filter(Boolean)
    : [];
  for (const mod of modules) {
    if (!MODULE_RE.test(mod)) throw new Error(`Invalid module name in modules input: "${mod}"`);
  }

  const suite = readInput(env, 'suite') || 'quick';
  if (!modules.length && !SUITE_RE.test(suite)) {
    throw new Error(`Invalid suite input: "${suite}"`);
  }

  const sarifArtifactName = readInput(env, 'sarifArtifactName') || 'CodeAnalysisLogs';
  if (!ARTIFACT_NAME_RE.test(sarifArtifactName) || isUnsafePathSegment(sarifArtifactName)) {
    throw new Error(`Invalid sarifArtifactName input: "${sarifArtifactName}"`);
  }

  const prStatusPathRaw = env.ADO_PR_STATUS_PATH ? String(env.ADO_PR_STATUS_PATH).trim() : '';
  if (prStatusPathRaw.includes('\0')) {
    throw new Error('ADO_PR_STATUS_PATH contains invalid NUL byte');
  }

  const stagingBase = (env.BUILD_ARTIFACTSTAGINGDIRECTORY && String(env.BUILD_ARTIFACTSTAGINGDIRECTORY).trim())
    || (env.AGENT_TEMPDIRECTORY && String(env.AGENT_TEMPDIRECTORY).trim())
    || '';
  if (stagingBase.includes('\0')) {
    throw new Error('Staging directory path contains invalid NUL byte');
  }

  return {
    targetPath,
    suite,
    modules,
    failOnBlocking: parseBoolInput(readInput(env, 'failOnBlocking'), true, 'failOnBlocking'),
    failOnNotChecked: parseBoolInput(readInput(env, 'failOnNotChecked'), true, 'failOnNotChecked'),
    publishSarif: parseBoolInput(readInput(env, 'publishSarif'), false, 'publishSarif'),
    sarifArtifactName,
    reportUrl: readInput(env, 'reportUrl'),
    prStatusPath: prStatusPathRaw ? path.resolve(cwd, prStatusPathRaw) : '',
    stagingBase,
  };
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
      file: String((issue && issue.file) || ''),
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

function allocateSarifReportDir(stagingBase) {
  if (stagingBase) {
    const dir = path.join(path.resolve(stagingBase), 'gatetest-sarif');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }
  return fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-ado-sarif-'));
}

function executeGateTestCli(cliPath, cfg, sarifReportDir, env) {
  const argv = [cliPath];
  if (cfg.modules.length > 0) {
    argv.push('--module', cfg.modules.join(','));
  } else {
    argv.push('--suite', cfg.suite);
  }
  argv.push('--format', 'json', '--project', cfg.targetPath);
  if (cfg.publishSarif && sarifReportDir) {
    argv.push('--sarif', '--report-dir', sarifReportDir);
  } else {
    argv.push('--no-artifacts');
  }

  const childEnv = {
    ...env,
    GATETEST_NO_TELEMETRY: '1',
    ...(cfg.publishSarif && sarifReportDir ? { GATETEST_NO_ARTIFACTS: '0' } : {}),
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

function emitCommands(stream, commands) {
  for (const line of commands) {
    stream.write(`${line}\n`);
  }
}

function failClosedResult(reporter, stdoutStream, stderrStream, reason) {
  const message = `GateTest NOT CHECKED: ${reason}`;
  const commands = [
    reporter.formatAzureDevOpsLogIssue({
      severity: 'HIGH',
      blocking: true,
      ruleId: 'gatetest:not-checked',
      message,
    }),
    reporter.formatAzureDevOpsComplete('Failed', message),
  ];
  emitCommands(stdoutStream, commands);
  stderrStream.write(`${message}\n`);
  return {
    exitCode: 2,
    gateStatus: 'NOT CHECKED',
    result: 'Failed',
    commands,
    prStatus: reporter.buildAzureDevOpsPrStatus({
      gateStatus: 'NOT CHECKED',
      blockingCount: 0,
      warningCount: 0,
      notCheckedCount: 1,
      unparsedFiles: 0,
      findings: [],
    }),
    sarifPath: null,
    error: reason,
  };
}

function runAzureDevOpsTask(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const stdoutStream = options.stdout || process.stdout;
  const stderrStream = options.stderr || process.stderr;
  const reporter = loadAzureDevOpsReporter();

  let cfg;
  try {
    cfg = validateTaskConfig(env, cwd);
  } catch (err) {
    return failClosedResult(reporter, stdoutStream, stderrStream, err.message);
  }

  let cliPath;
  try {
    cliPath = resolveCliPath(env);
  } catch (err) {
    return failClosedResult(reporter, stdoutStream, stderrStream, err.message);
  }

  let sarifReportDir = null;
  if (cfg.publishSarif) {
    try {
      sarifReportDir = allocateSarifReportDir(cfg.stagingBase);
    } catch (err) {
      return failClosedResult(reporter, stdoutStream, stderrStream, `Unable to prepare SARIF output directory: ${err.message}`);
    }
  }

  const run = executeGateTestCli(cliPath, cfg, sarifReportDir, env);
  if (!run.ok) {
    return failClosedResult(reporter, stdoutStream, stderrStream, run.error);
  }

  const scanSummary = fromCliJsonOutput(run.cliJson, cfg.reportUrl);
  if (!scanSummary) {
    return failClosedResult(reporter, stdoutStream, stderrStream, 'GateTest CLI returned an unrecognized JSON structure');
  }

  let sarifPath = null;
  if (cfg.publishSarif && sarifReportDir) {
    const candidate = path.join(sarifReportDir, SARIF_FILE_NAME);
    if (fs.existsSync(candidate)) {
      sarifPath = candidate;
    } else {
      scanSummary.notCheckedCount += 1;
      stderrStream.write(`GateTest NOT CHECKED: Expected SARIF file was not created at ${candidate}\n`);
    }
  }

  const formatted = reporter.formatAzureDevOpsLoggingCommands(scanSummary, {
    failOnBlocking: cfg.failOnBlocking,
    failOnNotChecked: cfg.failOnNotChecked,
    sarifPath,
    artifactName: cfg.sarifArtifactName,
    containerFolder: 'gatetest',
  });

  if (cfg.prStatusPath) {
    try {
      fs.mkdirSync(path.dirname(cfg.prStatusPath), { recursive: true });
      fs.writeFileSync(cfg.prStatusPath, `${JSON.stringify(formatted.prStatus, null, 2)}\n`, 'utf8');
    } catch (err) {
      return failClosedResult(
        reporter,
        stdoutStream,
        stderrStream,
        `Failed to write PR status output to ${cfg.prStatusPath}: ${err && err.message ? err.message : String(err)}`,
      );
    }
  }

  emitCommands(stdoutStream, formatted.commands);
  return {
    ...formatted,
    sarifPath,
  };
}

if (require.main === module) {
  try {
    const res = runAzureDevOpsTask();
    process.exit(res.exitCode);
  } catch (err) {
    const reporter = loadAzureDevOpsReporter();
    failClosedResult(reporter, process.stdout, process.stderr, err && err.message ? err.message : String(err));
    process.exit(2);
  }
}

module.exports = {
  runAzureDevOpsTask,
  validateTaskConfig,
  fromCliJsonOutput,
};
