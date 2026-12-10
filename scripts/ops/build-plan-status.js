#!/usr/bin/env node
'use strict';

/**
 * Instant git-derived build-plan status and receipt compactor (< 100ms).
 * Usage: node scripts/ops/build-plan-status.js [--json] [--drift] [--launch] [--limit N] [--since ref] [--compact] [--cwd dir]
 * Exit: 0 PASSED/clean, 1 BLOCKED or --drift found, 2 NOT CHECKED or --compact refused.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { PLAN_PATH } = require('../../src/core/build-plan');
const { RECEIPTS_DIR, loadPlanReceipts, parseGitPlanCommits, deriveLivePlanStatus } = require('../../src/core/build-plan-live');

const LAUNCH_PATH = 'docs/plans/launch-path.json';
const MAX_LIMIT = 10000;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9._/~^:-]{1,128}$/;

function validateLimit(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_LIMIT) throw new Error(`--limit must be an integer in 1..${MAX_LIMIT}, got ${JSON.stringify(raw)}`);
  return n;
}

function validateSince(since) {
  const parts = typeof since === 'string' ? since.split('..') : [];
  if (typeof since !== 'string' || !SAFE_GIT_REF_RE.test(since) || since.startsWith('-') || since.includes('@{') || since.includes('...') || parts.length > 2 || parts.some((p) => !p || p.startsWith('-'))) {
    throw new Error(`unsafe git ref/range for --since: ${JSON.stringify(since)}`);
  }
  return since;
}

function parseArgs(argv) {
  const opts = { json: false, drift: false, compact: false, launch: false, limit: 200, since: null, cwd: process.cwd() };
  const take = (a, i) => (a.includes('=') ? [a.slice(a.indexOf('=') + 1), i] : [argv[i + 1], i + 1]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--json') opts.json = true;
    else if (a === '--drift') opts.drift = true;
    else if (a === '--compact') opts.compact = true;
    else if (a === '--launch') opts.launch = true;
    else if (a === '--limit' || a.startsWith('--limit=')) { const [raw, next] = take(a, i); i = next; opts.limit = validateLimit(raw); }
    else if (a === '--since' || a.startsWith('--since=')) { const [raw, next] = take(a, i); i = next; opts.since = validateSince(raw); }
    else if (a === '--cwd' || a.startsWith('--cwd=')) {
      const [raw, next] = take(a, i); i = next;
      if (!raw || raw.startsWith('-')) throw new Error('--cwd requires a directory path');
      opts.cwd = path.resolve(raw);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

function readGitLog(cwd, { limit = 200, since = null } = {}) {
  const safeLimit = validateLimit(limit);
  const safeSince = since !== null && since !== undefined ? validateSince(since) : null;
  const range = safeSince ? (safeSince.includes('..') ? safeSince : `${safeSince}..HEAD`) : null;
  const args = ['log', '--first-parent', '-n', String(safeLimit), '--format=%H%x09%cs%x09%s', ...(range ? [range] : []), '--'];
  return { range: range || `HEAD (last ${safeLimit})`, text: execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) };
}

/** Canonical formatter matching docs/plans/build-plan.json (2-space top-level, compact single-line array rows). */
function formatBuildPlan(plan) {
  const keys = Object.keys(plan);
  const rows = keys.map((k, i) => {
    const v = plan[k];
    const c = i < keys.length - 1 ? ',' : '';
    if (!Array.isArray(v)) return `  ${JSON.stringify(k)}: ${JSON.stringify(v)}${c}`;
    if (!v.length) return `  ${JSON.stringify(k)}: []${c}`;
    return `  ${JSON.stringify(k)}: [\n${v.map((el, j) => `    ${JSON.stringify(el)}${j < v.length - 1 ? ',' : ''}`).join('\n')}\n  ]${c}`;
  });
  return `{\n${rows.join('\n')}\n}\n`;
}

function compactReceipts(cwd, effectivePlan, receiptFiles) {
  if (!receiptFiles.length) return [];
  const planPath = path.join(cwd, PLAN_PATH);
  const tmpPath = `${planPath}.tmp-${process.pid}-${Date.now()}`;
  try { fs.writeFileSync(tmpPath, formatBuildPlan(effectivePlan), 'utf8'); fs.renameSync(tmpPath, planPath); } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch (e) { if (e && e.code !== 'ENOENT') throw err; }
    throw err;
  }
  const dir = path.join(cwd, RECEIPTS_DIR);
  for (const file of receiptFiles) fs.unlinkSync(path.join(dir, file));
  return receiptFiles;
}

/** Per-wave counts and each item's status for docs/plans/launch-path.json against the (receipt-applied) plan. */
function launchView(cwd, plan) {
  const lp = JSON.parse(fs.readFileSync(path.join(cwd, LAUNCH_PATH), 'utf8'));
  const status = new Map(plan.items.map((i) => [i.id, i.status]));
  return lp.waves.map((w) => {
    const items = w.items.map((id) => ({ id, status: status.get(id) || 'missing' }));
    const count = (st) => items.filter((i) => i.status === st).length;
    return { id: w.id, title: w.title, decisions: w.decisions || [], done: count('done'), in_progress: count('in_progress'), open: count('open'), blocked: count('blocked'), missing: count('missing'), items };
  });
}

function formatLaunch(waves) {
  const lines = ['launch path (docs/plans/launch-path.json):'];
  for (const w of waves) {
    lines.push(`  ${w.id} ${w.title}: done ${w.done}, in_progress ${w.in_progress}, open ${w.open}, blocked ${w.blocked}${w.missing ? `, MISSING ${w.missing}` : ''}${w.decisions.length ? ` | decisions: ${w.decisions.join(', ')}` : ''}`);
    lines.push(`      ${w.items.map((i) => `${i.id}=${i.status}`).join(' ')}`);
  }
  return `${lines.join('\n')}\n`;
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
    for (const d of drift) lines.push(`  - ${d.id} [${d.status}]: ${d.unrecordedCommits.map((c) => `${c.pr ? `#${c.pr} ` : ''}${c.shortSha} (${c.date})`).join(', ')}`);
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
  let opts; let basePlan; let gitRes;
  try { opts = parseArgs(argv); } catch (err) { return fail('NOT CHECKED', { reason: err.message }, `NOT CHECKED: ${err.message}`, argv.includes('--json')); }
  try { basePlan = JSON.parse(fs.readFileSync(path.join(opts.cwd, PLAN_PATH), 'utf8')); } catch (err) { return fail('NOT CHECKED', { reason: `${PLAN_PATH} unreadable: ${err.message}` }, `NOT CHECKED: ${PLAN_PATH} unreadable: ${err.message}`, opts.json); }
  try { gitRes = readGitLog(opts.cwd, opts); } catch (err) { const msg = `git log failed: ${String(err.message).split('\n')[0]}`; return fail('NOT CHECKED', { reason: msg }, `NOT CHECKED: ${msg}`, opts.json); }
  const loaded = loadPlanReceipts(opts.cwd);
  const live = deriveLivePlanStatus(basePlan, {
    receipts: loaded.receipts, receiptProblems: loaded.problems, gitCommits: parseGitPlanCommits(gitRes.text),
    pathExists: (p) => fs.existsSync(path.join(opts.cwd, p)), now: new Date(),
  });
  if (opts.compact && live.status !== 'PASSED') {
    return fail(live.status, { compactedFiles: [], problems: live.problems }, `compact refused:\n${live.problems.map((p) => `  - ${p}`).join('\n')}`, opts.json);
  }
  let compactedFiles = [];
  if (opts.compact) {
    try { compactedFiles = compactReceipts(opts.cwd, live.effectivePlan, loaded.receipts.map((r) => r.file)); } catch (err) {
      return fail('NOT CHECKED', { reason: `compact failed: ${err.message}` }, `NOT CHECKED: compact failed: ${err.message}`, opts.json);
    }
  }
  const out = {
    status: live.status, durationMs: elapsed(), gitRange: gitRes.range, problems: live.problems,
    appliedReceiptIds: live.appliedReceiptIds, compactedFiles, summary: live.summary,
    driftChecked: live.driftChecked, drift: live.drift, inFlight: live.inFlight,
  };
  if (opts.launch) {
    let waves;
    try { waves = launchView(opts.cwd, live.effectivePlan); } catch (err) { return fail('NOT CHECKED', { reason: `${LAUNCH_PATH} unreadable: ${err.message}` }, `NOT CHECKED: ${LAUNCH_PATH} unreadable: ${err.message}`, opts.json); }
    out.launch = waves;
    process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : `${formatText(out).split('\n')[0]}\n${formatLaunch(waves)}`);
  } else process.stdout.write(opts.json ? `${JSON.stringify(out, null, 2)}\n` : formatText(out));
  if (live.status === 'NOT CHECKED') return 2;
  return (live.status === 'BLOCKED' || (opts.drift && live.drift.length > 0)) ? 1 : 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));
module.exports = { parseArgs, readGitLog, formatBuildPlan, compactReceipts, formatText, launchView, formatLaunch, main };
