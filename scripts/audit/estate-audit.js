#!/usr/bin/env node
'use strict';

/**
 * estate-audit: the deterministic, read-only auditor (ADR-037). No AI. It runs
 * every probe in scripts/audit/probes/, prints a summary, and optionally writes
 * a signed report and opens/updates/closes Merjax issues.
 *
 *   node scripts/audit/estate-audit.js [--write] [--emit-issues] [--json]
 *                                      [--dir <path>] [--only <probe-id>]
 *
 * Default is a DRY RUN: probes run, the summary prints, nothing is written and no
 * issue is touched. `--write` writes the signed report to /var/lib/gatetest/audit/
 * (or --dir). `--emit-issues` implies --write and talks to the forge.
 *
 * Exit: 0 every probe ok; 1 at least one breach; 3 at least one not_checked and no
 * breach (an unreadable source is never green, Doctrine #1); 2 usage error.
 */

const os = require('os');
const { buildContext } = require('./context');
const { PROBES } = require('./probes');
const { runProbe } = require('./lib');
const report = require('./report');
const emit = require('./emit-issues');
const blind = require('./blind');

function parseArgs(argv) {
  const o = { write: false, emit: false, json: false, dir: report.DEFAULT_DIR, only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--write') o.write = true;
    else if (a === '--emit-issues') { o.emit = true; o.write = true; }
    else if (a === '--json') o.json = true;
    else if (a === '--dry-run') { o.write = false; o.emit = false; }
    else if (a === '--dir' && argv[i + 1]) o.dir = argv[++i];
    else if (a === '--only' && argv[i + 1]) o.only = argv[++i];
    else return { error: `unknown argument: ${a}` };
  }
  return o;
}

/** Is the database session really read-only? Reported, never assumed. */
async function dbReadOnly(ctx) {
  try {
    const rows = await ctx.sql('SHOW default_transaction_read_only', []);
    return { readOnly: rows[0] && rows[0].default_transaction_read_only === 'on' ? 'on' : 'off' };
  } catch (err) {
    return { readOnly: 'not_checked', reason: String(err.message).slice(0, 120) };
  }
}

const line = (r) => {
  const detail = r.state === 'breach' ? r.breaches.map((b) => `${b.severity} ${b.summary}`).join('; ') : r.state === 'not_checked' ? r.reason : JSON.stringify(r.value === undefined ? '' : r.value);
  return `${r.state.padEnd(11)} ${r.id.padEnd(15)} ${detail}`;
};

async function emitIssues(rep, opts, ctx) {
  const token = emit.auditToken(ctx.env);
  if (!token) return { state: 'not_checked', reason: 'no audit forge token (GATETEST_AUDIT_FORGE_TOKEN or /etc/gatetest/audit-forge.token)' };
  const api = emit.client({ token });
  let issues;
  try {
    issues = await api.listIssues();
  } catch (err) {
    return { state: 'not_checked', reason: `forge unreadable: ${err.message}` };
  }
  const state = report.readState(opts.dir);
  const { actions, nextState } = emit.planActions({ report: rep, issues, state, now: ctx.now });
  const result = await emit.applyActions(api, actions);
  report.writeState(nextState, opts.dir);
  return { state: result.failed.length ? 'partial' : 'ok', planned: actions.length, ...result };
}

async function main(argv, out, ctx = buildContext()) {
  const opts = parseArgs(argv);
  if (opts.error) { out.write(`${opts.error}\n`); return 2; }
  const probes = opts.only ? PROBES.filter((p) => p.id === opts.only) : PROBES;
  if (!probes.length) { out.write(`no such probe: ${opts.only}\n`); return 2; }
  const results = [];
  for (const p of probes) results.push(await runProbe(p, ctx));
  if (!opts.only) {
    // The auditor's own sight: probes blind for lack of a database connection, sustained, become a P1 (blind.js).
    const spell = blind.evaluate({ results, since: report.readBlindSince(opts.dir), now: ctx.now });
    results.push(spell.result);
    if (opts.write && spell.since !== report.readBlindSince(opts.dir)) report.writeBlindSince(spell.since, opts.dir);
  }
  const rep = report.buildReport(results, { now: ctx.now, host: os.hostname(), db: await dbReadOnly(ctx), env: ctx.env });
  let written = null;
  let emitted = null;
  if (opts.write) written = report.writeReport(rep, opts.dir);
  if (opts.emit) emitted = await emitIssues(rep, opts, ctx);
  if (opts.json) out.write(`${JSON.stringify({ ...rep, written, emitted })}\n`);
  else {
    out.write(`estate-audit ${rep.generatedAt} ${opts.write ? '(report written)' : '(dry run: nothing written, no issue touched)'}\n`);
    for (const r of results) out.write(`${line(r)}\n`);
    const s = rep.summary;
    out.write(`summary: ${s.ok} ok, ${s.breach} breach${s.worstSeverity ? ` (worst ${s.worstSeverity})` : ''}, ${s.not_checked} not_checked; db read-only: ${rep.db.readOnly}; signature: ${rep.signature.algorithm}\n`);
    if (written) out.write(`report: ${written}\n`);
    if (emitted) out.write(`issues: ${emitted.state}${emitted.reason ? ` (${emitted.reason})` : ` planned=${emitted.planned} done=${emitted.done.length} failed=${emitted.failed.length}`}\n`);
  }
  if (rep.summary.breach) return 1;
  return rep.summary.not_checked ? 3 : 0;
}

if (require.main === module) {
  main(process.argv.slice(2), process.stdout).then(
    (code) => process.exit(code),
    (err) => { process.stderr.write(`estate-audit failed: ${err && err.message ? err.message : String(err)}\n`); process.exit(2); },
  );
}

module.exports = { main, parseArgs };
