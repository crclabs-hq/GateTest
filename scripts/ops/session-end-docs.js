#!/usr/bin/env node
'use strict';

/**
 * Session-end docs: are the docs a session leaves behind true?
 *
 *   node scripts/ops/session-end-docs.js [--base origin/main] [--today YYYY-MM-DD]
 *   exit 0 clean, 1 drift (each issue named), 2 not checked
 *
 * Replaces the Stop hook's call to owner-docs-fresh.js (GT-P.2, decision D-7:
 * "updated at the end of every coding session or an out of usage handoff").
 * Three checks, run on the tree as it stands (committed and uncommitted):
 *
 *   1. the owner docs were checked today (owner-docs-fresh.js `staleness`,
 *      imported: one definition);
 *   2. every living doc whose covered code changed since the merge-base with
 *      <base> changed too, or carries a Docs-Reviewed trailer (doc-impact.js,
 *      the same function the merge gate runs);
 *   3. if any plan item's status changed since the merge-base (a new item
 *      counts unless it is `open`), the handoff ledger and the pin changed
 *      too: the plan holds the work, they point at it.
 *
 * Drift outranks not-checked, because drift is actionable now; both print.
 * Node builtins only.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { staleness, readDocs } = require('./owner-docs-fresh');
const { runDocImpact, describe: describeImpact, mergeBase, changedFilesSince } = require('./doc-impact');

const PLAN = 'docs/plans/build-plan.json';
const LEDGER = 'docs/handoff/LEDGER.json';
const PIN = 'docs/handoff/pins/gatetest-session.md';

/** Items whose status moved: [{ id, from, to }]. A new item counts unless `open`. */
function planStatusChanges(basePlan, currentPlan) {
  const before = new Map(((basePlan && basePlan.items) || []).map((i) => [i.id, i.status]));
  const out = [];
  for (const it of (currentPlan && currentPlan.items) || []) {
    const from = before.get(it.id);
    if (from === it.status) continue;
    if (from === undefined && it.status === 'open') continue;
    out.push({ id: it.id, from: from === undefined ? '(new)' : from, to: it.status });
  }
  return out;
}

/** The plan at the merge-base: null when the file did not exist there, throws when git cannot say. */
function planAt(mb, cwd) {
  const git = (args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
  if (!git(['ls-tree', mb, '--', PLAN]).trim()) return null;
  return JSON.parse(git(['show', `${mb}:${PLAN}`]));
}

/** Ledger-and-pin check. Returns { drift: string[], notChecked: string[] }. */
function checkPlanFollowers({ mb, cwd }) {
  const drift = [];
  const notChecked = [];
  let base;
  let current;
  try {
    base = planAt(mb, cwd);
    current = JSON.parse(fs.readFileSync(path.join(cwd, PLAN), 'utf8'));
  } catch (err) {
    notChecked.push(`${PLAN} could not be compared with the merge-base: ${String(err.message).split('\n')[0]}`);
    return { drift, notChecked };
  }
  const moved = planStatusChanges(base, current);
  if (!moved.length) return { drift, notChecked };
  const changed = new Set(changedFilesSince(mb, { cwd, workingTree: true }));
  const list = moved.map((m) => `${m.id} ${m.from} -> ${m.to}`).join('; ');
  for (const follower of [LEDGER, PIN]) {
    if (!changed.has(follower)) drift.push(`${PLAN} changed item status (${list}) but ${follower} did not change; the ledger and the pin point at the plan and must move with it`);
  }
  return { drift, notChecked };
}

/** @returns {{code: 0|1|2, lines: string[]}} */
function check({ cwd = process.cwd(), base = 'origin/main', today = new Date().toISOString().slice(0, 10) } = {}) {
  const drift = [];
  const notChecked = [];

  const { stale, notChecked: unreadable } = staleness(readDocs(cwd), today);
  stale.forEach((s) => drift.push(`stale: ${s}`));
  unreadable.forEach((s) => notChecked.push(`${s}`));

  const impact = runDocImpact({ base, cwd, workingTree: true });
  if (impact.state === 'missing') drift.push(...describeImpact(impact, base));
  if (impact.state === 'not_checked') notChecked.push(`doc-impact against ${base}: ${impact.reason}`);

  const mb = mergeBase(base, cwd);
  if (mb) {
    const followers = checkPlanFollowers({ mb, cwd });
    drift.push(...followers.drift);
    notChecked.push(...followers.notChecked);
  } else {
    notChecked.push(`plan, ledger and pin: no merge-base with ${base}, so a status change cannot be seen`);
  }

  const lines = [
    ...drift.map((d) => `drift: ${d}`),
    ...notChecked.map((n) => `NOT CHECKED: ${n}`),
  ];
  if (!drift.length && !notChecked.length) lines.push(`session-end docs: clean (owner docs dated ${today}, ${(impact.files || []).length} changed file(s) against ${base})`);
  return { code: drift.length ? 1 : notChecked.length ? 2 : 0, lines };
}

function main(argv) {
  const arg = (name) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
  const today = arg('--today');
  if (today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(today)) {
    process.stderr.write(`not checked: --today needs YYYY-MM-DD, got ${JSON.stringify(today)}\n`);
    return 2;
  }
  const { code, lines } = check({ base: arg('--base') || 'origin/main', ...(today ? { today } : {}) });
  process.stdout.write(`${lines.join('\n')}\n`);
  return code;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { PLAN, LEDGER, PIN, planStatusChanges, checkPlanFollowers, check, main };
