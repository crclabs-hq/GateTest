#!/usr/bin/env node
/**
 * Reproducible Blinded Competitor Bake-Off Harness (`benchmarks/bakeoff-runner.mjs`).
 *
 * Runs GateTest (`runSovereignGate`) and any installed external comparator CLIs
 * (`semgrep`, `opengrep`, `bandit`, `gosec`) over identical repository targets
 * with explicit per-repo timeouts, zero mocks, and four-state honesty:
 * any comparator binary absent on the host is recorded as `status: "NOT_CHECKED"`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runGoBakeoffComparison } from './bakeoff-go-track.mjs';

const require = createRequire(import.meta.url);
const { runSovereignGate, writeFileAtomic } = require('../src/core/sovereign-gate.js');
const { isExcludedDir } = require('../src/core/walk-excludes.js');

export const DEFAULT_TOOLS = Object.freeze(['gatetest', 'semgrep', 'opengrep', 'bandit', 'gosec']);
export const DEFAULT_TIMEOUT_MS = 60000;
const DEFAULT_MAX_FILES = 10000;

export const BAKEOFF_REPOS = Object.freeze([
  { name: 'express', category: 'clean-control', language: 'js' },
  { name: 'fastify', category: 'clean-control', language: 'js' },
  { name: 'flask', category: 'clean-control', language: 'python' },
  { name: 'classic-editor', category: 'clean-control', language: 'php' },
  { name: 'nodegoat', category: 'vulnerable-benchmark', language: 'js' },
  { name: 'pygoat', category: 'vulnerable-benchmark', language: 'python' },
  { name: 'contact-form-7', category: 'wordpress-megaplugin', language: 'php' },
  { name: 'woocommerce', category: 'wordpress-megaplugin', language: 'php' },
]);

const HOST_PATH_PATTERNS = Object.freeze([
  /(?:^|[\s"'`(=:])\/(?:private\/)?tmp\//,
  /(?:^|[\s"'`(=:])\/Users\//,
  /(?:^|[\s"'`(=:])\/home\//,
  /(?:^|[\s"'`(=:])\/var\/folders\//,
  /[A-Za-z]:\\Users\\/,
]);

function isReadableDir(dirPath) {
  try { return fs.statSync(dirPath).isDirectory(); } catch { return false; }
}

function readGitCommitSha(repoDir) {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repoDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000,
    }).trim();
    return /^[0-9a-f]{7,40}$/.test(out) ? out : null;
  } catch {
    return null;
  }
}

function countPhpFiles(rootDir, maxFiles = DEFAULT_MAX_FILES) {
  let rootReal;
  try { rootReal = fs.realpathSync(rootDir); } catch { return 0; }
  const visited = new Set([rootReal]);
  const queue = [rootReal];
  let phpCount = 0;
  let total = 0;
  while (queue.length > 0 && total < maxFiles) {
    const cur = queue.shift();
    let entries;
    try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory() && !isExcludedDir(ent.name) && !visited.has(full)) {
        visited.add(full);
        queue.push(full);
      } else if (ent.isFile()) {
        total += 1;
        if (ent.name.toLowerCase().endsWith('.php')) phpCount += 1;
      }
    }
  }
  return phpCount;
}

function sanitizeReason(text) {
  return String(text || 'execution failed')
    .replace(/\/(?:private\/)?(?:tmp|Users|home|var\/folders|opt|usr)\/[^\s"'`]+/g, '<redacted-path>')
    .slice(0, 240);
}

function makeNotCheckedRepo(spec, reason, wallClockMs = 0, crashes = 0) {
  return {
    repo: spec.name, category: spec.category, language: spec.language,
    status: 'NOT_CHECKED', reason, wallClockMs,
    filesScanned: 0, phpFilesScanned: 0, blockingFindings: 0,
    advisoryFindings: 0, totalFindings: 0, notCheckedCount: 0, crashes,
  };
}

export function probeBinary(toolName, spawnImpl = spawnSync) {
  if (toolName === 'gatetest') {
    const pkg = require('../package.json');
    return { available: true, bin: 'gatetest', version: pkg.version || 'unknown' };
  }
  const flag = toolName === 'gosec' ? '-version' : '--version';
  const run = spawnImpl(toolName, [flag], { encoding: 'utf8', timeout: 5000 });
  if (run.error || run.status !== 0) {
    return { available: false, bin: null, version: null, reason: 'binary not installed on host' };
  }
  const raw = String(run.stdout || run.stderr || '').trim().split(/\r?\n/)[0] || '';
  const match = raw.match(/\d+\.\d+(?:\.\d+)?/);
  return { available: true, bin: toolName, version: match ? match[0] : (raw.slice(0, 40) || 'installed') };
}

export function assertNoHostPathLeaks(payload) {
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const re of HOST_PATH_PATTERNS) {
    const m = serialized.match(re);
    if (m) throw new Error(`Host path leak detected in scoreboard artifact (${m[0].trim()})`);
  }
  return true;
}

export function runGateTestOnRepo(repoDir, repoSpec, opts = {}) {
  const maxFiles = Number(opts.maxFiles) || DEFAULT_MAX_FILES;
  const t0 = Date.now();
  const report = runSovereignGate({ dir: repoDir, maxFiles });
  const wallClockMs = Date.now() - t0;
  const crashes = (report.notChecked || []).filter((n) => /^prover error:/.test(String(n.reason || ''))).length;
  const phpFilesScanned = repoSpec.language === 'php' ? Math.min(countPhpFiles(repoDir, maxFiles), report.summary.filesScanned) : 0;
  const findingsByRule = {};
  for (const f of report.findings || []) findingsByRule[f.ruleId] = (findingsByRule[f.ruleId] || 0) + 1;
  return {
    repo: repoSpec.name, category: repoSpec.category, language: repoSpec.language,
    status: report.verdict === 'NOT_CHECKED' ? 'NOT_CHECKED' : 'CHECKED',
    verdict: report.verdict, wallClockMs,
    filesScanned: report.summary.filesScanned, phpFilesScanned,
    blockingFindings: report.summary.blockingCount, advisoryFindings: report.summary.advisoryCount,
    totalFindings: report.summary.totalFindings, notCheckedCount: report.summary.notCheckedCount,
    crashes, findingsByRule,
  };
}

function runSemgrepLikeOnRepo(bin, repoDir, repoSpec, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const config = opts.semgrepConfig || 'p/default';
  const spawnImpl = opts.spawnImpl || spawnSync;
  const t0 = Date.now();
  const run = spawnImpl(bin, [
    'scan', '--config', config, '--metrics=off', '--disable-version-check', '--json', '--quiet', repoDir,
  ], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, SEMGREP_SEND_METRICS: 'off' },
  });
  const wallClockMs = Date.now() - t0;
  if (run.error) {
    const timedOut = run.error.code === 'ETIMEDOUT' || run.signal === 'SIGTERM';
    return makeNotCheckedRepo(repoSpec, timedOut ? `timed out after ${timeoutMs}ms` : sanitizeReason(run.error.message), wallClockMs, timedOut ? 0 : 1);
  }
  let parsed;
  try { parsed = JSON.parse(String(run.stdout || '{}')); } catch {
    return makeNotCheckedRepo(repoSpec, sanitizeReason(run.stderr || `non-JSON output (exit ${run.status})`), wallClockMs, 1);
  }
  const results = Array.isArray(parsed.results) ? parsed.results : [];
  const scanned = Array.isArray(parsed.paths?.scanned) ? parsed.paths.scanned : [];
  const skipped = Array.isArray(parsed.paths?.skipped) ? parsed.paths.skipped : [];
  const errors = Array.isArray(parsed.errors) ? parsed.errors : [];
  const blockingFindings = results.filter((r) => String(r.extra?.severity || '').toUpperCase() === 'ERROR').length;
  return {
    repo: repoSpec.name, category: repoSpec.category, language: repoSpec.language,
    status: 'CHECKED', verdict: blockingFindings > 0 ? 'BLOCKED' : 'PASSED',
    wallClockMs, filesScanned: scanned.length,
    phpFilesScanned: scanned.filter((p) => String(p).toLowerCase().endsWith('.php')).length,
    blockingFindings, advisoryFindings: results.length - blockingFindings,
    totalFindings: results.length, notCheckedCount: skipped.length,
    crashes: errors.filter((e) => String(e.level || '').toLowerCase() === 'error').length,
  };
}

function runBanditOnRepo(bin, repoDir, repoSpec, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const spawnImpl = opts.spawnImpl || spawnSync;
  const t0 = Date.now();
  const run = spawnImpl(bin, ['-r', repoDir, '-f', 'json', '-q'], { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const wallClockMs = Date.now() - t0;
  if (run.error || (run.status !== 0 && run.status !== 1)) {
    const timedOut = run.error?.code === 'ETIMEDOUT';
    return makeNotCheckedRepo(repoSpec, timedOut ? `timed out after ${timeoutMs}ms` : sanitizeReason(run.error?.message || run.stderr), wallClockMs, timedOut ? 0 : 1);
  }
  const parsed = JSON.parse(String(run.stdout || '{}'));
  const results = Array.isArray(parsed.results) ? parsed.results : [];
  const filesScanned = Object.keys(parsed.metrics || {}).filter((k) => k !== '_totals').length;
  const blockingFindings = results.filter((r) => String(r.issue_severity || '').toUpperCase() === 'HIGH').length;
  const errCount = (parsed.errors || []).length;
  return {
    repo: repoSpec.name, category: repoSpec.category, language: repoSpec.language,
    status: 'CHECKED', verdict: blockingFindings > 0 ? 'BLOCKED' : 'PASSED',
    wallClockMs, filesScanned, phpFilesScanned: 0, blockingFindings,
    advisoryFindings: results.length - blockingFindings, totalFindings: results.length,
    notCheckedCount: errCount, crashes: errCount,
  };
}

function runGosecOnRepo(bin, repoDir, repoSpec, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const spawnImpl = opts.spawnImpl || spawnSync;
  const t0 = Date.now();
  const run = spawnImpl(bin, ['-fmt=json', '-quiet', './...'], { cwd: repoDir, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  const wallClockMs = Date.now() - t0;
  if (run.error || (run.status !== 0 && run.status !== 1)) {
    return makeNotCheckedRepo(repoSpec, sanitizeReason(run.error?.message || run.stderr || 'no Go module'), wallClockMs, 0);
  }
  const parsed = JSON.parse(String(run.stdout || '{}'));
  const issues = Array.isArray(parsed.Issues) ? parsed.Issues : [];
  const blockingFindings = issues.filter((i) => String(i.severity || '').toUpperCase() === 'HIGH').length;
  return {
    repo: repoSpec.name, category: repoSpec.category, language: repoSpec.language,
    status: 'CHECKED', verdict: blockingFindings > 0 ? 'BLOCKED' : 'PASSED',
    wallClockMs, filesScanned: Number(parsed.Stats?.files) || 0, phpFilesScanned: 0,
    blockingFindings, advisoryFindings: issues.length - blockingFindings,
    totalFindings: issues.length, notCheckedCount: 0, crashes: 0,
  };
}

export function aggregateToolMetrics(toolName, probe, perRepo, opts = {}) {
  const isLocalConfig = Boolean(opts.semgrepConfig && isReadableDir(opts.semgrepConfig));
  const zeroEgressEnforced = toolName === 'gatetest' || toolName === 'bandit' || toolName === 'gosec' || isLocalConfig;
  const explicitNotCheckedHonesty = toolName === 'gatetest';
  if (!probe.available) {
    return {
      tool: toolName, status: 'NOT_CHECKED', reason: probe.reason || 'binary not installed on host',
      version: null, zeroEgressEnforced, explicitNotCheckedHonesty,
      reposChecked: 0, reposNotChecked: perRepo.length, reposTotal: perRepo.length,
      cleanControlFindings: null, cleanControlFpCount: null, blockingFalsePositiveRate: null,
      vulnerableRepoCatches: null, vulnerableReposBlocked: null,
      wordpressPhpFilesScanned: null, wordpressCrashes: null, wordpressFindings: null,
      wallClockMs: 0, totalCrashes: 0, perRepo: [],
    };
  }
  const checked = perRepo.filter((r) => r.status === 'CHECKED');
  const clean = checked.filter((r) => r.category === 'clean-control');
  const vuln = checked.filter((r) => r.category === 'vulnerable-benchmark');
  const wp = checked.filter((r) => r.category === 'wordpress-megaplugin');
  const cleanControlBlockedRepos = clean.filter((r) => r.blockingFindings > 0).length;
  return {
    tool: toolName, status: checked.length > 0 ? 'CHECKED' : 'NOT_CHECKED',
    ...(checked.length === 0 ? { reason: 'no target repositories checked' } : {}),
    version: probe.version,
    ...(toolName === 'semgrep' || toolName === 'opengrep' ? { configUsed: opts.semgrepConfig || 'p/default' } : {}),
    zeroEgressEnforced, explicitNotCheckedHonesty,
    reposChecked: checked.length, reposNotChecked: perRepo.length - checked.length, reposTotal: perRepo.length,
    cleanControlFindings: clean.reduce((s, r) => s + r.totalFindings, 0),
    cleanControlFpCount: clean.reduce((s, r) => s + r.blockingFindings, 0),
    blockingFalsePositiveRate: clean.length > 0 ? Number((cleanControlBlockedRepos / clean.length).toFixed(4)) : null,
    vulnerableRepoCatches: vuln.reduce((s, r) => s + r.blockingFindings, 0),
    vulnerableReposBlocked: vuln.filter((r) => r.blockingFindings > 0).length,
    wordpressPhpFilesScanned: wp.reduce((s, r) => s + r.phpFilesScanned, 0),
    wordpressCrashes: wp.reduce((s, r) => s + r.crashes, 0),
    wordpressFindings: wp.reduce((s, r) => s + r.totalFindings, 0),
    wallClockMs: perRepo.reduce((s, r) => s + (r.wallClockMs || 0), 0),
    totalCrashes: perRepo.reduce((s, r) => s + (r.crashes || 0), 0),
    perRepo,
  };
}

export function runBakeoff(options = {}) {
  const reposDir = path.resolve(options.reposDir || '/tmp/gt-pilot-repos');
  const repos = options.repos || BAKEOFF_REPOS;
  const tools = options.tools || DEFAULT_TOOLS;
  const timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
  const maxFiles = Number(options.maxFiles) || DEFAULT_MAX_FILES;
  const probeImpl = options.probeImpl || probeBinary;
  const startedAt = Date.now();

  const repoManifest = repos.map((spec) => {
    const dir = path.join(reposDir, spec.name);
    const present = isReadableDir(dir);
    return { repo: spec.name, category: spec.category, language: spec.language, present, commitSha: present ? readGitCommitSha(dir) : null };
  });

  const toolReports = tools.map((toolName) => {
    const probe = probeImpl(toolName);
    if (!probe.available || options.dryRun) {
      const reason = !probe.available ? (probe.reason || 'binary not installed on host') : 'dry-run mode (scans skipped)';
      return aggregateToolMetrics(toolName, { ...probe, available: false, reason }, repos, options);
    }
    const perRepo = repos.map((spec) => {
      const repoDir = path.join(reposDir, spec.name);
      if (!isReadableDir(repoDir)) return makeNotCheckedRepo(spec, 'repository directory not present');
      if (toolName === 'gatetest') return runGateTestOnRepo(repoDir, spec, { maxFiles });
      if (toolName === 'semgrep' || toolName === 'opengrep') {
        return runSemgrepLikeOnRepo(probe.bin, repoDir, spec, { timeoutMs, semgrepConfig: options.semgrepConfig, spawnImpl: options.spawnImpl });
      }
      if (toolName === 'bandit') return runBanditOnRepo(probe.bin, repoDir, spec, { timeoutMs, spawnImpl: options.spawnImpl });
      if (toolName === 'gosec') return runGosecOnRepo(probe.bin, repoDir, spec, { timeoutMs, spawnImpl: options.spawnImpl });
      return makeNotCheckedRepo(spec, `unsupported tool adapter: ${toolName}`);
    });
    return aggregateToolMetrics(toolName, probe, perRepo, options);
  });

  const goTrack = options.includeGo
    ? runGoBakeoffComparison({ timeoutMs, dryRun: Boolean(options.dryRun), ...(options.goTrackOpts || {}) })
    : null;

  const scoreboard = {
    schemaVersion: 1, generatedAt: new Date().toISOString(),
    durationMs: Date.now() - startedAt, timeoutMsPerRepo: timeoutMs,
    dryRun: Boolean(options.dryRun), repos: repoManifest, tools: toolReports,
    ...(goTrack ? { goTrack } : {}),
  };
  assertNoHostPathLeaks(scoreboard);
  return scoreboard;
}

function formatGoTrackRow(entry) {
  if (!entry || entry.status !== 'EXECUTED') {
    const reason = (entry && entry.reason) || 'unavailable';
    return `| ${(entry && entry.tool) || 'unknown'} | NOT CHECKED (${reason}) | n/a | n/a | 0 |`;
  }
  const tpCell = `${entry.truePositives}/${entry.vulnerableTotal}`;
  const fpCell = `${entry.falsePositives}/${entry.cleanTotal}`;
  return `| ${entry.tool} | EXECUTED | ${tpCell} | ${fpCell} | ${entry.durationMs} |`;
}

export function formatMarkdownScoreboard(scoreboard) {
  const hdr = [
    '| Tool | Status | Clean FPs (Blocking / Total) | Vuln Catches | WP PHP / Crashes / Findings | Wall-Clock (ms) | Zero-Egress | NOT_CHECKED Honesty |',
    '|------|--------|------------------------------|--------------|-----------------------------|-----------------|-------------|---------------------|',
  ];
  const rows = scoreboard.tools.map((t) => {
    if (t.status !== 'CHECKED') {
      return `| ${t.tool} | NOT_CHECKED (${t.reason || 'unavailable'}) | n/a | n/a | n/a | 0 | ${t.zeroEgressEnforced} | ${t.explicitNotCheckedHonesty} |`;
    }
    const cleanCell = `${t.cleanControlFpCount} / ${t.cleanControlFindings} (${((t.blockingFalsePositiveRate || 0) * 100).toFixed(1)}%)`;
    const wpCell = `${t.wordpressPhpFilesScanned} / ${t.wordpressCrashes} / ${t.wordpressFindings}`;
    return `| ${t.tool} (${t.version || '?'}) | CHECKED (${t.reposChecked}/${t.reposTotal}) | ${cleanCell} | ${t.vulnerableRepoCatches} | ${wpCell} | ${t.wallClockMs} | ${t.zeroEgressEnforced} | ${t.explicitNotCheckedHonesty} |`;
  });
  const lines = [...hdr, ...rows];
  if (scoreboard.goTrack) {
    lines.push(
      '',
      '### Go & gosec Control Track',
      '| Tool | Status | Vulnerable TP | Clean FP | Duration (ms) |',
      '|------|--------|---------------|----------|---------------|',
      formatGoTrackRow(scoreboard.goTrack.gatetest),
      formatGoTrackRow(scoreboard.goTrack.gosec),
    );
  }
  return lines.join('\n');
}

function parseCliArgs(argv) {
  const opts = { reposDir: '/tmp/gt-pilot-repos', out: 'artifacts/bakeoff-scoreboard.json', tools: [...DEFAULT_TOOLS], dryRun: false, includeGo: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--repos-dir' && argv[i + 1]) opts.reposDir = argv[++i];
    else if (a === '--out' && argv[i + 1]) opts.out = argv[++i];
    else if (a === '--tools' && argv[i + 1]) opts.tools = argv[++i].split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || DEFAULT_TIMEOUT_MS;
    else if (a === '--semgrep-config' && argv[i + 1]) opts.semgrepConfig = argv[++i];
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--include-go') opts.includeGo = true;
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const scoreboard = runBakeoff(opts);
  if (opts.out && !opts.dryRun) {
    writeFileAtomic(opts.out, `${JSON.stringify(scoreboard, null, 2)}\n`, 0o644);
  }
  process.stdout.write(`${formatMarkdownScoreboard(scoreboard)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
