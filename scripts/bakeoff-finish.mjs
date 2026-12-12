#!/usr/bin/env node
/**
 * Bake-off finisher (GT-S.32). Runs the one bake-off harness (benchmarks/bakeoff-runner.mjs)
 * with every comparator it can find, then stamps each tool row with the exact command that
 * measured it and checks the shape: every row is CHECKED with a command, or NOT_CHECKED with
 * a non-empty reason. Nothing is mocked; a tool that cannot run stays NOT_CHECKED.
 *
 *   node scripts/bakeoff-finish.mjs --repos-dir <dir> --tools-dir <dir> --out <file> [--opengrep-rules <yaml>]
 *   node scripts/bakeoff-finish.mjs --repos-dir <dir> --refresh-tool gatetest --into <scoreboard>   (re-measure one row, keep the others)
 *   node scripts/bakeoff-finish.mjs --reformat <file> [--carry-from <older scoreboard> --carry-tool gatetest]
 */
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { runBakeoff, aggregateToolMetrics, DEFAULT_TIMEOUT_MS } from '../benchmarks/bakeoff-runner.mjs';

const require = createRequire(import.meta.url);
const { writeFileAtomic } = require('../src/core/sovereign-gate.js');

const COMMANDS = Object.freeze({
  gatetest: 'runSovereignGate({ dir: <repo>, maxFiles: 10000 }) via node benchmarks/bakeoff-runner.mjs',
  semgrep: 'semgrep scan --config p/default --metrics=off --disable-version-check --json --quiet <repo>',
  opengrep: 'opengrep scan --config <p/default rules, local file> --json --quiet <repo>',
  bandit: 'bandit -r <repo> -f json -q',
  gosec: 'gosec -fmt=json -quiet ./...  (cwd=<repo>)',
});

/** Opengrep has no --metrics / --disable-version-check flags and cannot fetch registry packs. */
export function opengrepSpawn(rulesFile, spawnImpl = spawnSync) {
  return (bin, args, opts) => {
    if (path.basename(bin) !== 'opengrep') return spawnImpl(bin, args, opts);
    const out = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--metrics=off' || args[i] === '--disable-version-check') continue;
      if (args[i] === '--config') { out.push('--config', rulesFile); i += 1; continue; }
      out.push(args[i]);
    }
    return spawnImpl(bin, out, opts);
  };
}

const RATE_BASIS = 'clean-control repos with at least one blocking finding / clean-control repos checked; findings are not hand-judged, so this is a repo-block rate, not a judged false-positive rate';

/** A tool that analysed 0 files on a repo did not check it: say so instead of a green PASSED. */
export function markZeroCoverage(scoreboard) {
  scoreboard.tools = scoreboard.tools.map((t) => {
    if (t.status !== 'CHECKED' || t.tool === 'gatetest') return t;
    const perRepo = t.perRepo.map((r) => (r.status === 'CHECKED' && !(r.filesScanned > 0)
      ? { ...r, status: 'NOT_CHECKED', verdict: 'NOT_CHECKED', reason: `${t.tool} analysed 0 files in this repository (no source in a language it supports)` }
      : r));
    const out = aggregateToolMetrics(t.tool, { available: true, version: t.version }, perRepo, { semgrepConfig: t.configUsed });
    if (out.status === 'NOT_CHECKED') out.reason = `${t.tool} analysed 0 files in all ${perRepo.length} corpus repositories (no source in a language it supports)`;
    return out;
  });
  return scoreboard;
}

export function stampCommands(scoreboard) {
  for (const t of scoreboard.tools) {
    t.command = COMMANDS[t.tool] || `unsupported tool: ${t.tool}`;
    if (t.blockingFalsePositiveRate !== null && t.blockingFalsePositiveRate !== undefined) t.blockingFalsePositiveRateBasis = RATE_BASIS;
    if (t.status !== 'CHECKED' && !String(t.reason || '').trim()) t.reason = 'no reason recorded';
    for (const r of t.perRepo || []) {
      if (r.status === 'NOT_CHECKED' && !String(r.reason || '').trim()) {
        r.reason = `verdict NOT_CHECKED: ${Number(r.notCheckedCount) || 0} file(s) could not be analysed (parser unavailable or minified), 0 findings; never reported as a pass`;
      }
    }
  }
  return scoreboard;
}

export function validateScoreboardShape(scoreboard) {
  const problems = [];
  for (const t of scoreboard.tools || []) {
    if (t.status === 'CHECKED') {
      if (!String(t.command || '').trim()) problems.push(`${t.tool}: CHECKED without command`);
    } else if (t.status === 'NOT_CHECKED') {
      if (!String(t.reason || '').trim()) problems.push(`${t.tool}: NOT_CHECKED without reason`);
      if (!String(t.command || '').trim()) problems.push(`${t.tool}: NOT_CHECKED without attempted command`);
    } else {
      problems.push(`${t.tool}: status must be CHECKED or NOT_CHECKED (got ${t.status})`);
    }
    for (const r of t.perRepo || []) {
      if (r.status === 'NOT_CHECKED' && !String(r.reason || '').trim()) problems.push(`${t.tool}/${r.repo}: NOT_CHECKED without reason`);
    }
  }
  return problems;
}

/**
 * Compact, diffable serialization: any object or array whose children are all scalars sits on
 * one line, so each tool row and each per-repo row is one line. Same data as JSON.stringify.
 */
export function serializeScoreboard(value, depth = 0) {
  const pad = '  '.repeat(depth + 1);
  const isContainer = (v) => v !== null && typeof v === 'object';
  if (!isContainer(value)) return JSON.stringify(value);
  const entries = Array.isArray(value) ? value : Object.values(value);
  if (!entries.some(isContainer)) return JSON.stringify(value);
  const rows = Array.isArray(value)
    ? value.map((v) => `${pad}${serializeScoreboard(v, depth + 1)}`)
    : Object.entries(value).map(([k, v]) => `${pad}${JSON.stringify(k)}: ${serializeScoreboard(v, depth + 1)}`);
  const [open, close] = Array.isArray(value) ? ['[', ']'] : ['{', '}'];
  return `${open}\n${rows.join(',\n')}\n${'  '.repeat(depth)}${close}`;
}

/**
 * Carry one tool's row forward from an earlier scoreboard, unchanged, stamped with the time it was
 * measured. Used when the current engine cannot reproduce the old row: the old row stays a dated
 * measurement (never rewritten to match a regression) until the cause is fixed and it is re-run.
 */
export function carryToolRow(scoreboard, prior, toolName) {
  const old = (prior.tools || []).find((t) => t.tool === toolName);
  if (!old) throw new Error(`carry: ${toolName} not in the prior scoreboard`);
  const carried = { ...old, measuredAt: prior.generatedAt };
  scoreboard.tools = scoreboard.tools.map((t) => (t.tool === toolName ? carried : t));
  return stampCommands(scoreboard);
}

/**
 * Re-measure one tool on the current engine and replace only its row (stamped measuredAt = now);
 * every other tool row is kept as measured. The repo manifest takes the fresh commit shas.
 */
export function refreshToolRow(scoreboard, fresh, toolName) {
  const row = (fresh.tools || []).find((t) => t.tool === toolName);
  if (!row) throw new Error(`refresh: ${toolName} not in the fresh run`);
  scoreboard.tools = scoreboard.tools.map((t) => (t.tool === toolName ? { ...row, measuredAt: fresh.generatedAt } : t));
  scoreboard.repos = fresh.repos;
  scoreboard.generatedAt = fresh.generatedAt;
  return stampCommands(scoreboard);
}

function arg(argv, name) {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

function main() {
  const argv = process.argv.slice(2);
  const reformat = arg(argv, '--reformat');
  if (reformat) {
    let sb = JSON.parse(readFileSync(reformat, 'utf8'));
    const carryFrom = arg(argv, '--carry-from');
    if (carryFrom) sb = carryToolRow(sb, JSON.parse(readFileSync(carryFrom, 'utf8')), arg(argv, '--carry-tool') || 'gatetest');
    const problems = validateScoreboardShape(sb);
    if (problems.length) { process.stderr.write(`${problems.join('\n')}\n`); process.exit(1); }
    writeFileAtomic(reformat, `${serializeScoreboard(sb)}\n`, 0o644);
    return;
  }
  const reposDir = arg(argv, '--repos-dir');
  const toolsDir = arg(argv, '--tools-dir');
  const out = arg(argv, '--out') || 'artifacts/bakeoff-scoreboard.json';
  const rules = arg(argv, '--opengrep-rules');
  if (!reposDir) throw new Error('--repos-dir is required');
  if (toolsDir) {
    const dirs = [path.join(toolsDir, 'venv', 'bin'), path.join(toolsDir, 'bin')];
    process.env.PATH = `${dirs.join(path.delimiter)}${path.delimiter}${process.env.PATH}`;
  }
  const refresh = arg(argv, '--refresh-tool');
  if (refresh) {
    const into = arg(argv, '--into');
    if (!into) throw new Error('--refresh-tool needs --into <scoreboard>');
    const fresh = runBakeoff({ reposDir, tools: [refresh], timeoutMs: Number(arg(argv, '--timeout-ms')) || DEFAULT_TIMEOUT_MS });
    const merged = refreshToolRow(JSON.parse(readFileSync(into, 'utf8')), fresh, refresh);
    const bad = validateScoreboardShape(merged);
    if (bad.length) { process.stderr.write(`${bad.join('\n')}\n`); process.exit(1); }
    writeFileAtomic(into, `${serializeScoreboard(merged)}\n`, 0o644);
    return;
  }
  const spawnImpl = rules ? opengrepSpawn(path.resolve(rules)) : undefined;
  const sb = stampCommands(markZeroCoverage(runBakeoff({
    reposDir, timeoutMs: Number(arg(argv, '--timeout-ms')) || DEFAULT_TIMEOUT_MS, spawnImpl,
  })));
  const problems = validateScoreboardShape(sb);
  if (problems.length) { process.stderr.write(`${problems.join('\n')}\n`); process.exit(1); }
  writeFileAtomic(out, `${serializeScoreboard(sb)}\n`, 0o644);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
