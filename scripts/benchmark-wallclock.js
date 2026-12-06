#!/usr/bin/env node
'use strict';

/**
 * Dated Wall-Clock Benchmark Harness (GT-F.133 / research B6).
 * Measures GateTest CLI wall-clock ms on cached corpus repos and probes
 * optional external yardsticks (`semgrep`, `sonar-scanner`) with three-state
 * honesty (`NOT CHECKED` when absent or unconfigured in zero-egress runs).
 *
 * Usage: node scripts/benchmark-wallclock.js [--repos dir1,dir2] [--suite quick] [--json]
 */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'gatetest.js');
const DEFAULT_CORPUS_ROOT = path.join(os.homedir(), '.cache', 'gatetest-answer-keys', 'p2-1-oss-targets');
const DEFAULT_REPOS = Object.freeze(['rw-express', 'rw-fastify', 'rw-flask', 'rw-gin'].map((n) => path.join(DEFAULT_CORPUS_ROOT, n)));
const SOURCE_EXT = /\.(js|jsx|ts|tsx|py|go|rs|rb|java|php|cs|kt|swift|sql|sh|yml|yaml|json)$/i;
const SKIP_DIRS = new Set(['node_modules', '.git', '.gatetest', 'dist', 'build', '.next', 'coverage', 'vendor']);

function parseArgs(argv) {
  const opts = { repos: null, suite: 'quick', json: false, timeoutMs: 120_000 };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--repos' && argv[i + 1]) opts.repos = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a.startsWith('--repos=')) opts.repos = a.slice(8).split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--suite' && argv[i + 1]) opts.suite = argv[++i];
    else if (a.startsWith('--suite=')) opts.suite = a.slice(8);
  }
  return opts;
}

function collectMetadata() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const gitRes = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 5000 });
  const cpus = os.cpus() || [];
  return {
    date: new Date().toISOString(),
    gatetestVersion: String(pkg.version || 'unknown'),
    gitSha: gitRes.status === 0 && gitRes.stdout ? gitRes.stdout.trim() : 'unknown',
    nodeVersion: process.version,
    platform: os.platform(),
    arch: os.arch(),
    cpuModel: (cpus[0] && cpus[0].model) || 'unknown',
    cpuCores: cpus.length,
  };
}

function countSourceFiles(dir) {
  let count = 0;
  const stack = [dir];
  while (stack.length > 0) {
    const current = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch (err) { if (err) continue; }
    for (const entry of entries) {
      if (entry.isDirectory()) { if (!SKIP_DIRS.has(entry.name)) stack.push(path.join(current, entry.name)); }
      else if (SOURCE_EXT.test(entry.name)) count += 1;
    }
  }
  return count;
}

function probeExternalTool(tool) {
  const located = spawnSync(process.platform === 'win32' ? 'where' : 'which', [tool], { encoding: 'utf8', timeout: 5000 });
  const binary = located.status === 0 && located.stdout ? located.stdout.trim().split(/\r?\n/)[0] : null;
  if (!binary) return { tool, status: 'NOT CHECKED', binary: null, version: null, reason: 'binary not installed' };
  const ver = spawnSync(tool, ['--version'], { encoding: 'utf8', timeout: 10_000 });
  const version = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0] || 'unknown';
  return { tool, status: 'NOT CHECKED', binary, version, reason: 'zero-egress benchmark does not run unconfigured external rulesets or servers' };
}

function measureGateTest(repoDir, suite, timeoutMs) {
  const resolved = path.resolve(repoDir);
  const repo = path.basename(resolved);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
    return { repo, path: resolved, suite, status: 'NOT CHECKED', reason: 'repository path not found', wallMs: null, sourceFiles: null, exitCode: null };
  }
  const sourceFiles = countSourceFiles(resolved);
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-bench-'));
  let res;
  let wallMs;
  try {
    const started = process.hrtime.bigint();
    res = spawnSync(process.execPath, [CLI_PATH, '--suite', suite, '--report-only', '--parallel'], {
      cwd: resolved, stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs,
      env: { ...process.env, GATETEST_NO_TELEMETRY: '1', GATETEST_REPORT_DIR: reportDir, NODE_TEST_CONTEXT: '' },
    });
    wallMs = Math.round(Number(process.hrtime.bigint() - started) / 1e6);
  } finally { fs.rmSync(reportDir, { recursive: true, force: true }); }
  const timedOut = Boolean(res.error && res.error.code === 'ETIMEDOUT');
  return { repo, path: resolved, suite, status: timedOut ? 'NOT CHECKED' : 'MEASURED', reason: timedOut ? `timed out after ${timeoutMs}ms` : null, wallMs, sourceFiles, exitCode: res.status };
}

function runBenchmark(options = {}) {
  const repos = Array.isArray(options.repos) && options.repos.length > 0 ? options.repos : DEFAULT_REPOS;
  const suite = options.suite || 'quick';
  const timeoutMs = Number(options.timeoutMs) || 120_000;
  const externalTools = Array.isArray(options.externalTools) ? options.externalTools : ['semgrep', 'sonar-scanner'];
  return {
    metadata: collectMetadata(),
    suite,
    gatetest: repos.map((dir) => measureGateTest(dir, suite, timeoutMs)),
    externalYardsticks: externalTools.map((tool) => probeExternalTool(tool)),
  };
}

function formatText(report) {
  const m = report.metadata;
  const lines = [
    `GateTest Wall-Clock Benchmark — ${m.date}`,
    `Version: ${m.gatetestVersion} (${m.gitSha}) | Node ${m.nodeVersion} | ${m.platform}/${m.arch} | ${m.cpuModel} x${m.cpuCores}`,
    `Suite: ${report.suite}`, '', 'GateTest CLI:',
    ...report.gatetest.map((r) => (r.status === 'MEASURED' ? `  - ${r.repo}: ${r.wallMs}ms (${r.sourceFiles} files, exit=${r.exitCode})` : `  - ${r.repo}: NOT CHECKED (${r.reason})`)),
    '', 'External Yardsticks (Semgrep / SonarQube):',
    ...report.externalYardsticks.map((y) => `  - ${y.tool}: ${y.status}${y.version ? ` [v${y.version}]` : ''} (${y.reason})`),
  ];
  return lines.join('\n');
}

if (require.main === module) {
  const args = parseArgs(process.argv);
  const report = runBenchmark(args);
  process.stdout.write(`${args.json ? JSON.stringify(report, null, 2) : formatText(report)}\n`);
}

module.exports = { runBenchmark, collectMetadata, probeExternalTool, parseArgs, formatText };
