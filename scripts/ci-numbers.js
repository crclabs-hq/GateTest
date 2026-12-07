#!/usr/bin/env node
'use strict';

// ============================================================================
// ci-numbers - what GateTest's CI costs, read from the Gluecron runs API
// ============================================================================
// GT-0.2. The merge gate was cut on a hunch before it was measured. This reads
// the runs list of ccantynz/gatetest and writes docs/ops/CI-NUMBERS.md:
//
//   - "CI - merge gate": runs per day, run minutes p50 / p95, queue wait
//     (run_started_at - created_at) p50 / p95, and DUPLICATE gates (more than
//     one completed gate on the same head_sha: a PR run and the push-to-main
//     run for the same merge);
//   - scheduled runs per day, by workflow name.
//
// Three-state (docs/DOCTRINE.md #1): every number is measured or it is printed
// as NOT CHECKED with the reason. A missing token, an unreachable API, an empty
// list and a window the API could not fill each say so in the page, and the
// exit code is 2; a page that only listed what it found would read a dead API
// as a quiet CI.
//
// The computation is a pure function (computeNumbers), tested on a fixture in
// tests/ci-numbers.test.js; this file does the fetching and the writing.
//
// Usage:
//   MERJAX_TOKEN=... node scripts/ci-numbers.js [--days 7] [--repo owner/name]
//       [--out docs/ops/CI-NUMBERS.md] [--max-pages 1000] [--timings durations.json] [--stdout]
// Behind an HTTPS proxy on Node 22, add NODE_USE_ENV_PROXY=1. The token is only
// ever sent as the Authorization header; it is never printed or written.
//
// The API ignores `limit` and returns 30 rows a page; `per_page` (max 100) and
// `page` are the paging parameters (measured 2026-10-26), so this pages until it
// sees a run older than the window.
// ============================================================================

const fs = require('node:fs');
const path = require('node:path');

const GATE_NAME = 'CI — merge gate';
const DEFAULT_REPO = 'ccantynz/gatetest';
const { DEFAULT_GIT_HOST_URL: DEFAULT_BASE, merjaxEnv } = require('../src/core/git-host-config');
const DEFAULT_OUT = 'docs/ops/CI-NUMBERS.md';
// The listing is ordered per workflow, not by time, so a rarely-run workflow
// (the weekly digest) is reached only near its end. Measured 2026-11-20: ~11,000
// runs (~110 pages of 100), growing ~12 pages a week; 60 stopped short (issue
// #22344). 1000 pages leaves years of headroom; the cap still reports NOT CHECKED.
const DEFAULT_MAX_PAGES = 1000;
const DAY_MS = 86400000;
const FINISHED = new Set(['success', 'failure']);

/** Nearest-rank percentile of an ascending array; null when empty. */
function percentile(sorted, p) {
  if (!sorted.length) return null;
  return sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)];
}

const asc = (a, b) => a - b;
const time = (iso) => (iso ? Date.parse(iso) : NaN);
const round1 = (n) => Math.round(n * 10) / 10;

/** { n, p50, p95, max } over a list of numbers, or a NOT CHECKED reason. */
function spread(values, what) {
  const v = values.filter((x) => Number.isFinite(x) && x >= 0).sort(asc);
  if (!v.length) return { checked: false, reason: `no ${what} could be read from the runs list` };
  return { checked: true, n: v.length, p50: percentile(v, 50), p95: percentile(v, 95), max: v[v.length - 1] };
}

/** Gate runs that did their work to a verdict (a cancelled or superseded run did not). */
const isCompleted = (r) => FINISHED.has(r.conclusion);

function gateDuplicates(gate) {
  const bySha = new Map();
  for (const r of gate.filter(isCompleted)) {
    if (!r.head_sha) continue;
    if (!bySha.has(r.head_sha)) bySha.set(r.head_sha, []);
    bySha.get(r.head_sha).push(r);
  }
  const dups = [...bySha.entries()].filter(([, rs]) => rs.length > 1);
  let extraRuns = 0;
  let extraMinutes = 0;
  for (const [, rs] of dups) {
    // The first run is the one a merge needs; every later one is the repeat.
    const later = [...rs].sort((a, b) => time(a.created_at) - time(b.created_at)).slice(1);
    extraRuns += later.length;
    for (const r of later) {
      const m = (time(r.updated_at) - time(r.run_started_at)) / 60000;
      if (Number.isFinite(m) && m >= 0) extraMinutes += m;
    }
  }
  return {
    completedShas: bySha.size,
    duplicateShas: dups.length,
    extraRuns,
    extraMinutes: round1(extraMinutes),
    examples: dups.slice(0, 5).map(([sha, rs]) => ({ sha: sha.slice(0, 8), events: rs.map((r) => r.event).sort().join('+') })),
  };
}

function countBy(rows, key) {
  const out = {};
  for (const r of rows) out[key(r)] = (out[key(r)] || 0) + 1;
  return out;
}

function gateNumbers(gate, windowDays) {
  if (!gate.length) return { checked: false, reason: `no "${GATE_NAME}" runs in the window` };
  const finished = gate.filter(isCompleted);
  const minutes = finished.map((r) => (time(r.updated_at) - time(r.run_started_at)) / 60000);
  const waits = gate.map((r) => (time(r.run_started_at) - time(r.created_at)) / 1000);
  return {
    checked: true,
    runs: gate.length,
    perDay: round1(gate.length / windowDays),
    byEvent: countBy(gate, (r) => r.event || 'unknown'),
    byConclusion: countBy(gate, (r) => r.conclusion || r.status || 'unknown'),
    minutes: spread(minutes, 'finished-run duration (run_started_at to updated_at)'),
    queueWaitSeconds: spread(waits, 'queue wait (created_at to run_started_at)'),
    duplicates: gateDuplicates(gate),
  };
}

function scheduledNumbers(runs, windowDays) {
  const sched = runs.filter((r) => r.event === 'schedule');
  const names = countBy(sched, (r) => r.name || '(unnamed)');
  const failed = countBy(sched.filter((r) => r.conclusion === 'failure'), (r) => r.name || '(unnamed)');
  const byWorkflow = Object.entries(names)
    .map(([name, n]) => ({ name, runs: n, perDay: round1(n / windowDays), failed: failed[name] || 0 }))
    .sort((a, b) => b.runs - a.runs || a.name.localeCompare(b.name));
  return { runs: sched.length, perDay: round1(sched.length / windowDays), byWorkflow };
}

/**
 * Every number the page shows, from a runs list. Pure: `now` and the list are
 * the only inputs.
 * @param {object[]} runs workflow_runs as the Gluecron runs API returns them
 * @param {{ now: number|Date, days?: number, gateName?: string }} opts
 */
function computeNumbers(runs, opts) {
  const now = +opts.now;
  const days = opts.days || 7;
  const requestedFrom = now - days * DAY_MS;
  if (!Array.isArray(runs) || runs.length === 0) {
    return { checked: false, reason: 'the runs list is empty, so nothing was measured', requestedDays: days };
  }
  const stamped = runs.filter((r) => Number.isFinite(time(r.created_at)));
  const inWindow = stamped.filter((r) => time(r.created_at) >= requestedFrom && time(r.created_at) <= now);
  if (!inWindow.length) return { checked: false, reason: `no run was created in the last ${days} day(s)`, requestedDays: days };
  // A window is only as long as the data covers: if nothing older than its
  // start was seen, the API stopped short (or the repo is younger).
  const sawOlder = stamped.some((r) => time(r.created_at) < requestedFrom);
  const from = sawOlder ? requestedFrom : Math.min(...inWindow.map((r) => time(r.created_at)));
  const windowDays = Math.max((now - from) / DAY_MS, 1 / 24);
  const gate = inWindow.filter((r) => r.name === (opts.gateName || GATE_NAME));
  return {
    checked: true,
    requestedDays: days,
    window: { from: new Date(from).toISOString(), to: new Date(now).toISOString(), days: round1(windowDays), truncated: !sawOlder },
    runsInWindow: inWindow.length,
    gate: gateNumbers(gate, windowDays),
    scheduled: scheduledNumbers(inWindow, windowDays),
  };
}

/**
 * Per-file test durations from `scripts/run-tests.js --timings <path>`:
 * [{ file, ms, status }]. A missing or unreadable file is NOT CHECKED.
 */
function computeTimings(records, source) {
  if (!Array.isArray(records) || !records.length) return { checked: false, source, reason: 'no per-file durations were read' };
  const ms = records.map((r) => r.ms).filter((x) => Number.isFinite(x) && x >= 0).sort(asc);
  if (!ms.length) return { checked: false, source, reason: 'the durations file has no readable duration' };
  const slowest = [...records].sort((a, b) => b.ms - a.ms || a.file.localeCompare(b.file)).slice(0, 5).map((r) => ({ file: r.file, ms: r.ms }));
  return { checked: true, source, files: ms.length, totalSeconds: round1(ms.reduce((a, b) => a + b, 0) / 1000), p50ms: percentile(ms, 50), p95ms: percentile(ms, 95), slowest };
}

function readTimings(file, fsImpl = fs) {
  if (!file) return { checked: false, source: null, reason: 'no durations file was given (--timings); the merge gate writes one to /tmp on its runner, which nothing keeps' };
  try {
    return computeTimings(JSON.parse(fsImpl.readFileSync(file, 'utf8')), file);
  } catch (err) {
    return { checked: false, source: file, reason: `the durations file could not be read (${err.code || err.message})` };
  }
}

function timingsRows(t) {
  if (!t) return [];
  if (!t.checked) return ['', '## Test file durations', '', `NOT CHECKED: ${t.reason}.`];
  return [
    '', '## Test file durations', '',
    `Source: \`${t.source}\` (\`scripts/run-tests.js --timings\`, wall clock per file).`, '',
    '| Number | Value |', '|---|---|',
    `| Files timed | ${t.files} |`,
    `| Sum of file times | ${t.totalSeconds} s |`,
    `| Per-file time | p50 ${t.p50ms} ms / p95 ${t.p95ms} ms |`,
    `| Slowest | ${t.slowest.map((x) => `${x.file} ${x.ms} ms`).join('; ')} |`,
  ];
}

const DATA_RE = /^<!-- ci-numbers-data: ([A-Za-z0-9+/=]+) -->$/m;

/**
 * Re-render a generated page from the data block it carries and compare. A
 * number typed over by hand no longer equals what the generator produces.
 * @returns {{ ok: boolean, reason?: string }}
 */
function verifyPage(md) {
  const m = DATA_RE.exec(md);
  if (!m) return { ok: false, reason: 'the page carries no ci-numbers-data block' };
  let data;
  try { data = JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')); } catch { return { ok: false, reason: 'the data block is not valid' }; }
  const again = renderMarkdown(data.numbers, data.meta);
  return again === md ? { ok: true } : { ok: false, reason: 'the page differs from what the generator produces from its own data (hand-edited?)' };
}

// --- rendering --------------------------------------------------------------

const secs = (n) => `${Math.round(n)} s`;
const mins = (n) => `${round1(n)} min`;

function pair(s, fmt) {
  return s.checked ? `p50 ${fmt(s.p50)} / p95 ${fmt(s.p95)} (n=${s.n})` : `NOT CHECKED: ${s.reason}`;
}

function gateRows(g, runsUrl) {
  const src = `${runsUrl}; gate runs by name`;
  if (!g.checked) return [`| every gate number | NOT CHECKED: ${g.reason} | ${src} |`];
  const d = g.duplicates;
  const events = Object.entries(g.byEvent).map(([k, v]) => `${k} ${v}`).join(', ');
  return [
    `| Gate runs per day | ${g.perDay} (${g.runs} runs; ${events}) | ${src}, \`created_at\` |`,
    `| Run minutes | ${pair(g.minutes, mins)} | \`updated_at - run_started_at\` of runs that concluded success or failure |`,
    `| Queue wait | ${pair(g.queueWaitSeconds, secs)} | \`run_started_at - created_at\`, every gate run that started |`,
    `| Duplicate gates | ${d.duplicateShas} of ${d.completedShas} head shas had more than one completed gate (${d.extraRuns} repeat runs, ${d.extraMinutes} min of repeat work${d.examples.length ? `; e.g. ${d.examples.map((e) => `${e.sha} ${e.events}`).join(', ')}` : ''}) | completed gates grouped by \`head_sha\` (success or failure; cancelled and superseded runs do not count) |`,
  ];
}

function scheduledRows(s) {
  if (!s.runs) return ['| (no scheduled run in the window) | 0 | 0 | 0 |'];
  return [
    ...s.byWorkflow.map((w) => `| ${w.name} | ${w.perDay} | ${w.runs} | ${w.failed} |`),
    `| **all scheduled workflows** | **${s.perDay}** | **${s.runs}** | |`,
  ];
}

/**
 * The page. `meta`: { generatedAt, repo, runsUrl, command, notes: string[] }.
 * Every state is printed: a failed fetch or an empty list is a NOT CHECKED
 * section, never a table of zeros.
 */
function renderMarkdown(numbers, meta) {
  const data = Buffer.from(JSON.stringify({ numbers, meta })).toString('base64');
  const out = [
    '<!-- GENERATED by scripts/ci-numbers.js - do not hand-edit. -->',
    '',
    '# CI numbers',
    '',
    `> **Generated file - do not hand-edit.** Regenerate with \`${meta.command}\`. Every number below is read from ${meta.runsUrl} and carries its source; anything that could not be read says NOT CHECKED and why.`,
    '',
    `Generated ${meta.generatedAt} for \`${meta.repo}\`.`,
    '',
  ];
  if (!numbers.checked) {
    out.push('## NOT CHECKED', '', `- ${numbers.reason}`, ...(meta.notes || []).map((n) => `- ${n}`), ...timingsRows(meta.timings), '', `<!-- ci-numbers-data: ${data} -->`, '');
    return `${out.join('\n')}\n`;
  }
  const w = numbers.window;
  out.push(
    `**Window:** ${w.from} to ${w.to} (${w.days} days, ${numbers.runsInWindow} runs created in it; ${numbers.requestedDays} days asked for).`,
    ...(w.truncated ? ['', `**Window shorter than asked:** no run older than ${numbers.requestedDays} day(s) was returned, so the numbers cover ${w.days} day(s) only.`] : []),
    '',
    `## ${GATE_NAME}`,
    '',
    '| Number | Value | Source |',
    '|---|---|---|',
    ...gateRows(numbers.gate, meta.runsUrl),
    '',
    '## Scheduled runs per day, by workflow',
    '',
    `Source: ${meta.runsUrl}, runs with \`event = schedule\`, grouped by \`name\`.`,
    '',
    '| Workflow | Runs per day | Runs in window | Failed |',
    '|---|---|---|---|',
    ...scheduledRows(numbers.scheduled),
    ...timingsRows(meta.timings),
    '',
    '## Not checked',
    '',
    '- MB downloaded and per-step timings: the runs API carries neither (job logs do), so they are not measured. Per-file test durations are above when a durations file was given.',
    ...(meta.notes || []).map((n) => `- ${n}`),
    '',
    `<!-- ci-numbers-data: ${data} -->`,
    '',
  );
  return `${out.join('\n')}\n`;
}

// --- fetching ---------------------------------------------------------------

/**
 * The listing is ordered by per-workflow run number, not by time, so a page
 * holding one old run says nothing about the other workflows, and a workflow
 * whose runs sit on a later page does not exist yet when paging decides to
 * stop. So reading is per workflow, against the KNOWN workflows too (the repo's
 * own `name:` fields): a workflow is reached once a run older than the window
 * start was seen for it.
 * @returns {string[]} workflows (seen or known) not yet reached back past `from`
 */
function unreachedWorkflows(runs, from, known = []) {
  const oldest = new Map(known.map((k) => [k, Infinity]));
  for (const r of runs) {
    const t = time(r.created_at);
    if (!Number.isFinite(t)) continue;
    const k = r.name || '(unnamed)';
    if (!oldest.has(k) || t < oldest.get(k)) oldest.set(k, t);
  }
  return [...oldest.entries()].filter(([, t]) => !(t < from)).map(([k]) => k).sort();
}

const { workflowPath } = require('./ops/workflow-dir');

/** The `name:` of each workflow file in dir: the definition of record. */
function knownWorkflowNames(dir = workflowPath(path.join(__dirname, '..')), fsImpl = fs) {
  try {
    return fsImpl.readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => {
      const m = /^name:\s*(.+?)\s*$/m.exec(fsImpl.readFileSync(path.join(dir, f), 'utf8').replace(/\r/g, ''));
      return m ? m[1].replace(/^(['"])(.*)\1$/, '$2') : null;
    }).filter(Boolean);
  } catch { return []; }
}

/**
 * Page the runs list until every workflow has reached back past the window; a run older than the window is seen. Never throws:
 * a failure comes back as `error` with whatever pages were read.
 * @returns {Promise<{ runs: object[], pages: number, error: string|null, exhausted: boolean, unreached: string[] }>}
 */
async function fetchRuns({ repo = DEFAULT_REPO, token, knownWorkflows, days = 7, now = Date.now(), perPage = 100, maxPages = DEFAULT_MAX_PAGES, base = DEFAULT_BASE, fetchImpl = globalThis.fetch }) {
  if (!token) return { runs: [], pages: 0, error: 'MERJAX_TOKEN (or GLUECRON_TOKEN) is not set, so the runs API was not asked', exhausted: false, unreached: [...(knownWorkflows || [])] };
  if (typeof fetchImpl !== 'function') return { runs: [], pages: 0, error: 'this Node has no fetch', exhausted: false, unreached: [...(knownWorkflows || [])] };
  // Paging may stop early only against a known set of workflows: with none, a
  // workflow whose runs sit on a later page cannot be told from one that has none.
  const known = knownWorkflows || knownWorkflowNames();
  const blind = known.length === 0;
  const from = now - days * DAY_MS;
  const runs = [];
  for (let page = 1; page <= maxPages; page += 1) {
    const url = `${base}/api/v2/repos/${repo}/actions/runs?per_page=${perPage}&page=${page}`;
    let rows;
    try {
      const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' } });
      if (!res.ok) return { runs, pages: page - 1, exhausted: false, unreached: unreachedWorkflows(runs, from, known), error: `the runs API answered HTTP ${res.status} on page ${page}` };
      const body = await res.json();
      rows = Array.isArray(body.workflow_runs) ? body.workflow_runs : null;
    } catch (err) {
      return { runs, pages: page - 1, exhausted: false, unreached: unreachedWorkflows(runs, from, known), error: `the runs API could not be reached on page ${page} (${(err.cause && err.cause.code) || err.message})` };
    }
    if (!rows) return { runs, pages: page - 1, exhausted: false, unreached: unreachedWorkflows(runs, from, known), error: `the runs API answer on page ${page} has no workflow_runs array` };
    runs.push(...rows);
    if (rows.length < perPage) return { runs, pages: page, error: null, exhausted: true, unreached: [] };
    if (!blind && !unreachedWorkflows(runs, from, known).length) return { runs, pages: page, error: null, exhausted: false, unreached: [] };
  }
  const unreached = unreachedWorkflows(runs, from, known);
  return { runs, pages: maxPages, exhausted: false, unreached, error: `stopped at ${maxPages} pages before reaching ${days} day(s) back` };
}

// --- CLI --------------------------------------------------------------------

/** Notes for the page: why paging stopped, and every workflow that was not read back to the window. */
function workflowNotes(fetched, known, days, now) {
  const notes = fetched.error ? [`${fetched.error}; ${fetched.runs.length} runs were read from ${fetched.pages} page(s)`] : [];
  if (fetched.unreached.length) notes.push(`NOT CHECKED, not read back ${days} day(s) before the listing ended: ${fetched.unreached.join('; ')}`);
  const seen = new Set(fetched.runs.map((r) => r.name || '(unnamed)'));
  const quiet = known.filter((k) => !seen.has(k));
  if (fetched.exhausted && quiet.length) notes.push(`No run in the listing (it was read to its end) for: ${quiet.join('; ')}`);
  return notes;
}

function parseArgs(argv) {
  const o = { days: 7, repo: DEFAULT_REPO, out: DEFAULT_OUT, maxPages: DEFAULT_MAX_PAGES, stdout: false, timings: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--days') o.days = Number(argv[++i]);
    else if (a === '--repo') o.repo = argv[++i];
    else if (a === '--out') o.out = argv[++i];
    else if (a === '--max-pages') o.maxPages = Number(argv[++i]);
    else if (a === '--timings') o.timings = argv[++i];
    else if (a === '--stdout') o.stdout = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if (!(o.days > 0) || !(o.maxPages >= 1) || !/^[\w.-]+\/[\w.-]+$/.test(o.repo || '')) throw new Error('usage: ci-numbers.js [--days n] [--repo owner/name] [--out path] [--max-pages n] [--timings durations.json] [--stdout]');
  return o;
}

async function main(argv = process.argv.slice(2), env = process.env) {
  const o = parseArgs(argv);
  const now = Date.now();
  const known = knownWorkflowNames();
  const fetched = await fetchRuns({ repo: o.repo, token: merjaxEnv('TOKEN', env), knownWorkflows: known, days: o.days, now, maxPages: o.maxPages });
  const numbers = computeNumbers(fetched.runs, { now, days: o.days });
  const notes = workflowNotes(fetched, known, o.days, now);
  const md = renderMarkdown(numbers, {
    generatedAt: new Date(now).toISOString(),
    repo: o.repo,
    runsUrl: `${DEFAULT_BASE}/api/v2/repos/${o.repo}/actions/runs?per_page=100&page=N`,
    command: 'MERJAX_TOKEN=<read-only token> node scripts/ci-numbers.js',
    notes,
    timings: readTimings(o.timings),
  });
  if (o.stdout) process.stdout.write(md);
  else {
    fs.mkdirSync(path.dirname(path.resolve(o.out)), { recursive: true });
    fs.writeFileSync(o.out, md);
    process.stdout.write(`ci-numbers: wrote ${o.out} (${fetched.runs.length} runs, ${fetched.pages} page(s))${numbers.checked ? '' : ' - NOT CHECKED'}\n`);
  }
  return numbers.checked && !fetched.error && !fetched.unreached.length ? 0 : 2;
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }, (err) => { process.stderr.write(`ci-numbers: ${err.message}\n`); process.exitCode = 2; });
}

module.exports = { GATE_NAME, percentile, computeNumbers, computeTimings, readTimings, knownWorkflowNames, workflowNotes, verifyPage, unreachedWorkflows, renderMarkdown, fetchRuns, parseArgs, main };
