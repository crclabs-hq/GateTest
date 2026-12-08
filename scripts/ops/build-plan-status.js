#!/usr/bin/env node
'use strict';

/**
 * Instant git-derived build-plan status and receipt compactor (< 100ms).
 * Usage: node scripts/ops/build-plan-status.js [--json] [--drift] [--limit N] [--since ref] [--compact] [--cwd dir]
 * Exit: 0 PASSED/clean, 1 BLOCKED or --drift found, 2 NOT CHECKED or --compact refused.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PLAN_PATH } = require('../../src/core/build-plan');
const { RECEIPTS_DIR, loadPlanReceipts, parseGitPlanCommits, deriveLivePlanStatus } = require('../../src/core/build-plan-live');

function parseArgs(argv) {
  const opts = { json: false, drift: false, compact: false, limit: 200, since: null, cwd: process.cwd() };
  const take = (a, i) => (a.includes('=') ? [a.slice(a.indexOf('=') + 1), i] : [argv[i + 1], i + 1]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--drift') opts.drift = true;
    else if (a === '--compact') opts.compact = true;
    else if (a === '--limit' || a.startsWith('--limit=')) {
      const [raw, next] = take(a, i); i = next;
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 1) throw new Error(`--limit must be a positive integer, got ${JSON.stringify(raw)}`);
      opts.limit = n;
    } else if (a === '--since' || a.startsWith('--since=')) {
      const [raw, next] = take(a, i); i = next;
      if (!raw || raw.startsWith('-')) throw new Error('--since requires a git ref or range');
      opts.since = raw;
    } else if (a === '--cwd' || a.startsWith('--cwd=')) {
      const [raw, next] = take(a, i); i = next;
      if (!raw || raw.startsWith('-')) throw new Error('--cwd requires a directory path');
      opts.cwd = path.resolve(raw);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function readGitLog(cwd, { limit, since }) {
  const range = since ? (since.includes('..') ? since : `${since}..HEAD`) : null;
  const args = ['log', '--first-parent', '-n', String(limit), '--format=%H%x09%cs%x09%s'];
  if (range) args.push(range);
  return { range: range || `HEAD (last ${limit})`, text: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
}

function compactReceipts(cwd, effectivePlan, receiptFiles) {
  if (!receiptFiles.length) return [];
  const planPath = path.join(cwd, PLAN_PATH);
  const tmpPath = `${planPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(effectivePlan, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, planPath);
  const dir = path.join(cwd, RECEIPTS_DIR);
  for (const file of receiptFiles) fs.unlinkSync(path.join(dir, file));
  return receiptFiles;
}

function formatText(out) {
  const { status, durationMs, summary, appliedReceiptIds, problems, drift, compactedFiles, gitRange } = out;
  const bs = summary.counts.byStatus;
  const lines = [
    `build-plan status: ${status} (${durationMs}ms) | total ${summary.counts.total} (done ${bs.done || 0}, in_progress ${bs.in_progress || 0}, open ${bs.open || 0}, blocked ${bs.blocked || 0}) | receipts: ${appliedReceiptIds.length} | drift: ${drift.length} item(s) [${gitRange}]`,
  ];
  if (appliedReceiptIds.length) lines.push(`applied receipts: ${appliedReceiptIds.join(', ')}`);
  if (compactedFiles.length) lines.push(`compacted receipts: ${compactedFiles.join(', ')}`);
  if (problems.length) lines.push('problems:', ...problems.map((p) => `  - ${p}`));
  if (drift.length) {
    lines.push(`unrecorded merged PR drift (${drift.length} item(s)):`);
    for (const d of drift) {
      const refs = d.unrecordedCommits.map((c) => `${c.pr ? `#${c.pr} ` : ''}${c.shortSha} (${c.date})`).join(', ');
      lines.push(`  - ${d.id} [${d.status}]: ${refs}`);
    }
  }
  const phases = Object.keys(summary.next);
  if (phases.length) lines.push('next open items per phase:', ...phases.map((ph) => `  phase ${ph}: ${summary.next[ph].map((i) => i.id).join(', ')}`));
  if (summary.waitingOnCraig.length) lines.push(`waiting on Craig (${summary.waitingOnCraig.length}): ${summary.waitingOnCraig.map((d) => d.id).join(', ')}`);
  return `${lines.join('\n')}\n`;
}

function main(argv) {
  const t0 = process.hrtime.bigint();
  const elapsed = () => Math.round((Number(process.hrtime.bigint() - t0) / 1e6) * 100) / 100;
  const fail = (status, payload, msg, asJson) => {
    if (asJson) process.stdout.write(`${JSON.stringify({ status, durationMs: elapsed(), ...payload }, null, 2)}\n`);
    else process.stderr.write(`${msg}\n`);
    return 2;
  };
  let opts;
  try { opts = parseArgs(argv); } catch (err) { return fail('NOT CHECKED', { reason: err.message }, `NOT CHECKED: ${err.message}`, argv.includes('--json')); }
  let basePlan;
  try { basePlan = JSON.parse(fs.readFileSync(path.join(opts.cwd, PLAN_PATH), 'utf8')); } catch (err) {
    return fail('NOT CHECKED', { reason: `${PLAN_PATH} unreadable: ${err.message}` }, `NOT CHECKED: ${PLAN_PATH} unreadable: ${err.message}`, opts.json);
  }
  let gitRes;
  try { gitRes = readGitLog(opts.cwd, opts); } catch (err) {
    const msg = `git log failed: ${String(err.message).split('\n')[0]}`;
    return fail('NOT CHECKED', { reason: msg }, `NOT CHECKED: ${msg}`, opts.json);
  }
  const loaded = loadPlanReceipts(opts.cwd);
  const live = deriveLivePlanStatus(basePlan, {
    receipts: loaded.receipts, receiptProblems: loaded.problems, gitCommits: parseGitPlanCommits(gitRes.text),
    pathExists: (p) => fs.existsSync(path.join(opts.cwd, p)), now: new Date(),
  });
  if (opts.compact && live.problems.length > 0) {
    return fail('BLOCKED', { compactedFiles: [], problems: live.problems }, `compact refused:\n${live.problems.map((p) => `  - ${p}`).join('\n')}`, opts.json);
  }
  let compactedFiles = [];
  if (opts.compact) {
    try { compactedFiles = compactReceipts(opts.cwd, live.effectivePlan, loaded.receipts.map((r) => r.file)); } catch (err) {
      return fail('NOT CHECKED', { reason: `compact failed: ${err.message}` }, `NOT CHECKED: compact failed: ${err.message}`, opts.json);
    }
  }
  const out = {
    status: live.status, durationMs: elapsed(), gitRange: gitRes.range, problems: live.problems,
    appliedReceiptIds: live.appliedReceiptIds, compactedFiles, summary: live.summary, drift: live.drift, inFlight: live.inFlight,
  };
  process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : formatText(out));
  return (live.problems.length > 0 || (opts.drift && live.drift.length > 0)) ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { parseArgs, readGitLog, compactReceipts, formatText, main };
