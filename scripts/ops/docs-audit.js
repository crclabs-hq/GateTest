#!/usr/bin/env node
'use strict';

/**
 * Docs audit: the nightly, deterministic run of every doc-truth checker over the real tree, plus
 * the list of living docs nobody has touched in a month. GT-P.5 (Craig 2026-10-26, decision D-3).
 * No AI call, no network: git, the tree and the checkers in scripts/ops/doc-truth.js.
 *
 *   node scripts/ops/docs-audit.js                       # print the markdown section
 *   node scripts/ops/docs-audit.js --today 2026-10-27    # pin the date (tests, replays)
 *   node scripts/ops/docs-audit.js --only bind,stale     # run some sections only
 *   node scripts/ops/docs-audit.js --root <dir>          # audit another tree (a temp copy)
 *
 * Exit codes (Doctrine #1, three states): 0 clean; 1 findings; 2 NOT CHECKED (a checker that
 * cannot run, a checker that found nothing to compare, history too shallow to date a doc, or a bad
 * flag). A checker that cannot run is a "not checked" line, never a pass. Findings outrank
 * not-checked: a tree with both exits 1, and the output still lists what was not checked.
 *
 * The same checkers, the same docs and the same shrink-only allow-lists as tests/doc-truth.test.js
 * (they live in scripts/ops/doc-truth.js), so the audit is never redder or greener than the test.
 * The retired-names section runs tests/retired-names.test.js itself: its file walk and allow-list
 * live in that test, and a second copy here would be a second definition (Doctrine #4).
 *
 * The workflow that calls this is .gluecron/workflows/blocking-on-craig.yml, which appends the
 * section to the "Blocking on Craig" issue (scripts/ops/blocking-on-craig.js --append).
 * Node builtins and doc-truth only.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync, execFileSync } = require('child_process');
const dt = require('./doc-truth');

const STALE_AFTER_DAYS = 30;
const MS_PER_DAY = 86400000;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const todayIso = (now = new Date()) => now.toISOString().slice(0, 10);
const utcDay = (iso) => { const m = DATE_RE.exec(iso); return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])); };
const isIsoDate = (v) => typeof v === 'string' && DATE_RE.test(v) && todayIso(new Date(utcDay(v))) === v;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const git = (root, args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 26 }).trim();
const readDoc = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

/* ------------------------------------------------------------------ the sections */

/** A section's raw result: what was compared (`checked`), what is wrong, and what could not be judged. */
const section = (id, title, checked, findings = [], notChecked = [], unit = 'claim') => ({ id, title, checked, unit, findings, notChecked });

/** A checker that compared nothing has proved nothing: the extractor may be broken (Doctrine #1). */
const nothingCompared = (what) => `no ${what} was found to compare: the extractor found nothing, which is not a pass`;

function auditCadence(root) {
  const truth = dt.cadenceTruth(root);
  const findings = [];
  let checked = 0;
  for (const doc of dt.CADENCE_DOCS) {
    const r = dt.cadenceProblems(doc, readDoc(root, doc), truth);
    checked += r.checked;
    findings.push(...r.problems.map((p) => p.message));
  }
  return section('cadence', 'Cadences claimed in docs', checked, findings, checked ? [] : [nothingCompared('cadence claim')]);
}

function auditBind(root) {
  const truth = dt.bindTruth(root);
  if (!truth.unitHost) return section('bind', 'Bind address claimed in docs', 0, [], ['no -H <ip> was read from the gatetest-web unit, so there is no address to compare against']);
  const findings = [];
  let checked = 0;
  for (const doc of dt.BIND_DOCS) {
    const text = readDoc(root, doc);
    checked += dt.bindClaims(text).length + dt.bindDefaultClaims(text).length;
    findings.push(...dt.bindProblems(doc, text, truth).map((p) => p.message));
  }
  return section('bind', 'Bind address claimed in docs', checked, findings, checked ? [] : [nothingCompared('bind statement')]);
}

function auditCitedPaths(root) {
  const topLevel = dt.topLevelNames(root);
  const docs = dt.citeDocs(root);
  const broken = [];
  let checked = 0;
  for (const doc of docs) {
    const text = readDoc(root, doc);
    checked += dt.citedPaths(text, topLevel, path.posix.dirname(doc) === '.' ? '' : path.posix.dirname(doc)).length;
    broken.push(...dt.brokenCitations(doc, text, { root, topLevel }));
  }
  const { unlisted, stale } = dt.diffAllowList(broken.map(dt.citeKey), dt.allowedCitations());
  const findings = [
    ...broken.filter((b) => unlisted.some((u) => u.startsWith(`${dt.citeKey(b)} (`))).map((b) => b.message),
    ...stale.map((s) => `allow-list entry ${s} in scripts/ops/doc-truth.js is no longer a broken citation: delete the entry`),
  ];
  return section('cited-paths', 'Paths and links cited in docs', checked, findings, checked ? [] : [nothingCompared('path citation')]);
}

/** Tail of a failing node:test run: the `not ok` lines and the first lines of each error. */
function failureLines(output) {
  const lines = String(output).split('\n');
  const out = lines.filter((l) => /^\s*not ok /.test(l)).map((l) => l.trim());
  const errors = lines.map((l, i) => (/^\s*error: /.test(l) ? lines.slice(i, i + 3).map((x) => x.trim()).join(' ') : null)).filter(Boolean);
  return [...out, ...errors].slice(0, 12);
}

function auditRetired(root) {
  const title = 'Retired names in docs';
  const test = path.join(dt.ROOT, 'tests', 'retired-names.test.js');
  if (path.resolve(root) !== path.resolve(dt.ROOT)) return section('retired-names', title, 0, [], ['audited tree is not this checkout: tests/retired-names.test.js reads the tree it lives in']);
  if (!fs.existsSync(test)) return section('retired-names', title, 0, [], ['tests/retired-names.test.js is missing']);
  // NODE_TEST_CONTEXT makes a nested `node --test` act as a child of the outer runner and print no summary.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const r = spawnSync(process.execPath, ['--test', test], { cwd: dt.ROOT, env, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 26 });
  if (r.error) return section('retired-names', title, 0, [], [`could not run tests/retired-names.test.js: ${r.error.message}`]);
  const out = `${r.stdout}\n${r.stderr}`;
  const pass = Number((/^# pass (\d+)/m.exec(out) || [])[1] || 0);
  if (r.status === 0 && pass > 0) return section('retired-names', title, pass, [], [], 'test');
  if (r.status === 0) return section('retired-names', title, 0, [], ['tests/retired-names.test.js ran no tests']);
  const why = failureLines(out);
  return section('retired-names', title, pass, [`tests/retired-names.test.js failed${why.length ? `: ${why.join(' | ')}` : ` (exit ${r.status})`}`], [], 'test');
}

/* ------------------------------------------------------------------ stale living docs */

/** Commit shas at the shallow boundary: history before them is not in this checkout. */
function shallowBoundary(root) {
  try {
    if (git(root, ['rev-parse', '--is-shallow-repository']) !== 'true') return new Set();
    const file = path.resolve(root, git(root, ['rev-parse', '--git-path', 'shallow']));
    return new Set(fs.readFileSync(file, 'utf8').split('\n').map((l) => l.trim()).filter(Boolean));
  } catch { return new Set(); } // error-ok — an unreadable boundary list means "assume complete"; the git log call below names real failures
}

/**
 * Living docs (docs/LIVING-DOCS.json) whose last commit is more than `limit` days before `today`.
 * Three states per doc. A doc whose last commit is the shallow boundary has an unknown date: it
 * is stale if even the boundary is older than the limit (the real change is older still), and
 * NOT CHECKED otherwise. A shallow checkout never makes a doc look fresh.
 */
function auditStale(root, today, limit = STALE_AFTER_DAYS) {
  const title = `Stale living docs (no commit in ${limit} days)`;
  const findings = [];
  const notChecked = [];
  let checked = 0;
  const boundary = shallowBoundary(root);
  for (const doc of dt.livingPaths(root)) {
    if (!fs.existsSync(path.join(root, doc))) { findings.push(`${doc} is listed in docs/LIVING-DOCS.json and is not in the tree`); continue; }
    let sha;
    let date;
    try {
      [sha, date] = git(root, ['log', '-1', '--format=%H %cs', '--', doc]).split(' ');
    } catch (err) { notChecked.push(`${doc}: git log failed (${String(err.message).split('\n')[0]})`); continue; }
    if (!sha || !isIsoDate(date)) { notChecked.push(`${doc}: git has no commit for it, so its age is unknown`); continue; }
    const age = Math.round((utcDay(today) - utcDay(date)) / MS_PER_DAY);
    const old = age > limit;
    if (boundary.has(sha) && !old) { notChecked.push(`${doc}: its last visible commit is the shallow-clone boundary (${date}), so its real age is unknown`); continue; }
    checked += 1;
    if (old) findings.push(`${doc} was last changed ${date}, ${plural(age, 'day')} ago${boundary.has(sha) ? ' or earlier (shallow clone)' : ''}; the limit is ${limit}`);
  }
  return section('stale', title, checked, findings, notChecked, 'doc');
}

/* ------------------------------------------------------------------ run + render */

const SECTIONS = [
  ['cadence', (root) => auditCadence(root), 'Cadences claimed in docs'],
  ['bind', (root) => auditBind(root), 'Bind address claimed in docs'],
  ['cited-paths', (root) => auditCitedPaths(root), 'Paths and links cited in docs'],
  ['retired-names', (root) => auditRetired(root), 'Retired names in docs'],
  ['stale', (root, today) => auditStale(root, today), 'Stale living docs'],
];

/** Run the sections (all, or `only`). A section that throws is NOT CHECKED with the reason, never skipped. */
function runAudit({ root = dt.ROOT, today = todayIso(), only = null } = {}) {
  const sections = SECTIONS.filter(([id]) => !only || only.includes(id)).map(([id, run, title]) => {
    try { return run(root, today); } catch (err) { // error-ok — the failure becomes the section's "not checked" line
      return section(id, title, 0, [], [`could not run: ${String(err.message).split('\n')[0]}`]);
    }
  });
  return { date: today, sections };
}

/** 0 clean, 1 findings, 2 not checked. Findings outrank not-checked. */
function auditExit(results) {
  if (!results || !Array.isArray(results.sections) || results.sections.length === 0) return 2;
  if (results.sections.some((s) => s.findings.length)) return 1;
  return results.sections.some((s) => s.notChecked.length) ? 2 : 0;
}

function stateOf(s) {
  if (s.findings.length) return `${plural(s.findings.length, 'finding')}${s.notChecked.length ? `, ${s.notChecked.length} not checked` : ''}`;
  return s.notChecked.length ? 'NOT CHECKED' : 'clean';
}

/** The markdown section. Pure: results in, text out. */
function renderAudit(results) {
  const secs = results.sections;
  const findings = secs.reduce((n, s) => n + s.findings.length, 0);
  const unchecked = secs.reduce((n, s) => n + s.notChecked.length, 0);
  const out = [`## Docs audit (${results.date})`, ''];
  if (secs.length === 0) out.push('**NOT CHECKED** — no section ran.');
  else if (findings) out.push(`**${plural(findings, 'finding')}** in ${plural(secs.filter((s) => s.findings.length).length, 'section')} of ${secs.length}${unchecked ? `; ${unchecked} not checked` : ''}.`);
  else if (unchecked) out.push(`**NOT CHECKED** — ${plural(unchecked, 'thing')} could not be judged; nothing found wrong in the rest.`);
  else out.push(`**Clean** — ${plural(secs.length, 'section')}, nothing found.`);
  for (const s of secs) {
    out.push('', `### ${s.title}: ${stateOf(s)}`);
    if (s.checked) out.push('', `Checked ${plural(s.checked, s.unit || 'claim')}.`);
    if (s.findings.length) out.push('', ...s.findings.map((f) => `- ${f}`));
    if (s.notChecked.length) out.push('', ...s.notChecked.map((f) => `- NOT CHECKED: ${f}`));
  }
  out.push('');
  return out.join('\n');
}

/* ------------------------------------------------------------------ CLI */

function parseArgs(argv) {
  const opts = { root: dt.ROOT, today: todayIso(), only: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root' && argv[i + 1]) opts.root = path.resolve(argv[++i]);
    else if (a === '--today' && argv[i + 1]) opts.today = argv[++i];
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i].split(',').map((x) => x.trim()).filter(Boolean);
    else if (a === '--help' || a === '-h') opts.help = true;
    else throw new Error(`unknown argument "${a}" (use --root <dir>, --today YYYY-MM-DD, --only <ids>)`);
  }
  if (!isIsoDate(opts.today)) throw new Error(`--today must be YYYY-MM-DD, got "${opts.today}"`);
  const unknown = (opts.only || []).filter((id) => !SECTIONS.some(([s]) => s === id));
  if (unknown.length) throw new Error(`unknown section ${unknown.join(', ')} (known: ${SECTIONS.map(([s]) => s).join(', ')})`);
  return opts;
}

function main(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try { opts = parseArgs(argv); } catch (err) {
    io.stderr.write(`docs-audit: ${err.message}\n`);
    return 2;
  }
  if (opts.help) {
    io.stdout.write('usage: docs-audit.js [--root <dir>] [--today YYYY-MM-DD] [--only cadence,bind,cited-paths,retired-names,stale]\nexit 0 clean, 1 findings, 2 not checked\n');
    return 0;
  }
  const results = runAudit(opts);
  io.stdout.write(renderAudit(results));
  return auditExit(results);
}

module.exports = { STALE_AFTER_DAYS, runAudit, renderAudit, auditExit, auditStale, main, parseArgs, SECTIONS };

if (require.main === module) process.exitCode = main(process.argv.slice(2));
