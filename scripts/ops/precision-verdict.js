#!/usr/bin/env node
'use strict';

// ============================================================================
// precision-verdict — the real-world corpus shards joined into one answer:
// MEASURED (ok / FAIL) or NOT CHECKED, per manifest repo.
// ============================================================================
// Read by .gluecron/workflows/precision.yml's "Summarise" step and printed
// again by its verdict. The corpus runs as N shard steps
// (scripts/real-world-precision.js --shard i/N --write-json <file>), and a
// shard can stop short of its repos: a clone that failed, a scan that hit
// the 30-minute step cap (exit 124), a JSON that was never written. A verdict
// that only counted the FAILs it saw would read every repo nobody measured as
// fine (docs/DOCTRINE.md #1: the bug shape that matters most is "reports
// success while doing nothing"). So this starts from the MANIFEST and asks,
// for each repo, which shard measured it at the pinned commit; a repo no
// shard measured is NOT CHECKED, and the run is red.
//
// Vocabulary: the same three words as the e2e nightly (docs/DOCTRINE.md #6;
// scripts/ops/e2e-summary.js), and the same `<area>: <sentence>` line shape
// for what was NOT CHECKED. Nothing is imported from
// scripts/ops/e2e-not-checked.js: its HOST_GAPS are messages a Playwright
// spec raises about its browser host, and no definition there fits a corpus
// shard.
//
// Judged here, from the manifest, not copied from the shard: a shard's `ok`
// was computed against the manifest it ran with; if the two disagree the
// manifest wins and the disagreement is a problem (a stale shard).
//
// Exit codes: 0 every manifest repo measured at its pinned sha and within
// its bound; 1 any FAIL, any NOT CHECKED, or a shard set that is not one
// measurement of the manifest (a repo in two shards, i/of that does not
// match the files given, a repo the manifest no longer has); 2 usage, or a
// manifest that cannot be read (never "no repos, so nothing failed").

const fs = require('node:fs');
const path = require('node:path');
const { MANIFEST } = require('../real-world-precision');

/** One definition of the manifest path: real-world-precision.js's. */
const DEFAULT_MANIFEST = MANIFEST;

/**
 * Read one shard JSON. Never throws: a missing or unparsable file is
 * `json: null` with the error, which `verdict` turns into NOT CHECKED.
 * @param {string} file
 * @returns {{file: string, json: object|null, error?: string}}
 */
function readShard(file) {
  try {
    return { file, json: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (err) {
    return { file, json: null, error: err && err.message ? err.message : String(err) };
  }
}

/** The manifest's bound for a repo as the gate prints it. */
function boundOf(repo) {
  if (typeof repo.maxBlocking === 'number') return { kind: 'ceiling', value: repo.maxBlocking, text: `ceiling ${repo.maxBlocking}` };
  if (typeof repo.minBlocking === 'number') return { kind: 'floor', value: repo.minBlocking, text: `floor ${repo.minBlocking}` };
  return { kind: null, value: null, text: '-' };
}

/** A shard JSON as real-world-precision.js writes it: shard {index, of}, expected[], repos[], complete. */
function isShardJson(json) {
  return Boolean(json && typeof json === 'object' && json.shard && Number.isInteger(json.shard.index) && Number.isInteger(json.shard.of)
    && Array.isArray(json.expected) && Array.isArray(json.repos) && typeof json.complete === 'boolean');
}

/**
 * Join the shards against the manifest. Pure.
 * @param {{manifest: {repos: Array<{name: string, sha: string, maxBlocking?: number, minBlocking?: number}>},
 *   shards: Array<{file: string, json: object|null, error?: string}>}} input
 * @returns {{ok: boolean,
 *   rows: Array<{name: string, state: 'ok'|'FAIL'|'NOT CHECKED', blocking: number|null, bound: string,
 *     environment: number|null, live: number|null, shard: string|null}>,
 *   failures: string[], notChecked: string[], problems: string[],
 *   counts: {repos: number, measured: number, fail: number, notChecked: number, environment: number, live: number}}}
 */
function verdict({ manifest, shards }) {
  const problems = [];
  const notChecked = [];
  const failures = [];
  const repos = manifest && Array.isArray(manifest.repos) ? manifest.repos : [];
  if (repos.length === 0) problems.push('manifest has no repos — nothing to judge is not a pass');
  if (!Array.isArray(shards) || shards.length === 0) problems.push('no shard file was given — nothing was measured');

  const usable = [];
  const unreadable = [];
  for (const s of shards || []) {
    const base = path.basename(s.file);
    if (!s.json) {
      unreadable.push(base);
      notChecked.push(`shard: ${base} could not be read (${s.error || 'no content'}), so nothing it would have measured is known`);
      continue;
    }
    if (!isShardJson(s.json)) {
      notChecked.push(`shard: ${base} is not a shard JSON (no shard/expected/repos/complete), so nothing it would have measured is known`);
      continue;
    }
    usable.push({ base, json: s.json });
  }

  // The shard set must be one split: every i/of says of = files given, and
  // each index appears once. A repeated index means two steps ran the same
  // shard and some other shard never ran.
  const given = (shards || []).length;
  const byIndex = new Map();
  for (const s of usable) {
    const { index, of } = s.json.shard;
    if (of !== given) problems.push(`shard: ${s.base} says shard ${index}/${of} but ${given} shard files were given`);
    if (index < 1 || index > given) problems.push(`shard: ${s.base} says shard ${index}/${of} — index ${index} is outside 1..${given}`);
    if (!byIndex.has(index)) byIndex.set(index, []);
    byIndex.get(index).push(s.base);
  }
  for (const [index, files] of [...byIndex.entries()].sort((a, b) => a[0] - b[0])) {
    if (files.length > 1) {
      const missing = [];
      for (let i = 1; i <= given; i += 1) if (!byIndex.has(i)) missing.push(`${i}/${given}`);
      problems.push(`shard: shard ${index}/${given} appears twice (${files.join(', ')}) and shard ${missing.join(', ') || '?'} never`);
    }
  }

  // Where each repo was measured, and what every shard said it could not measure.
  const measuredIn = new Map();
  const expectedIn = new Map();
  const reasons = new Map();
  const stoppedBefore = new Map();
  const manifestNames = new Set(repos.map((r) => r.name));
  for (const s of usable) {
    for (const r of s.json.repos) {
      if (!r || typeof r.name !== 'string') { problems.push(`shard: ${s.base} has a repo entry without a name`); continue; }
      if (!manifestNames.has(r.name)) problems.push(`shard: ${r.name} is in ${s.base} but not in the manifest — a stale shard against a newer manifest`);
      if (!measuredIn.has(r.name)) measuredIn.set(r.name, []);
      measuredIn.get(r.name).push({ base: s.base, row: r });
    }
    for (const name of s.json.expected) {
      if (!expectedIn.has(name)) expectedIn.set(name, []);
      expectedIn.get(name).push(s.base);
    }
    const failedHere = new Set();
    for (const f of Array.isArray(s.json.failures) ? s.json.failures : []) {
      const m = /^([^:]+): (.*)$/.exec(String(f));
      if (!m) continue;
      if (/^could not be measured/.test(m[2])) failedHere.add(m[1]);
      if (!reasons.has(m[1])) reasons.set(m[1], `${s.base}: ${m[2]}`);
    }
    // `complete` (the writer: every expected repo measured or recorded as
    // not measurable) is read, and held to what the shard itself shows.
    const measuredHere = new Set(s.json.repos.map((r) => r && r.name));
    const unaccounted = s.json.expected.filter((n) => !measuredHere.has(n) && !failedHere.has(n));
    if (s.json.complete && unaccounted.length) {
      problems.push(`shard: ${s.base} says complete: true but ${unaccounted.join(', ')}, which it expected, ${unaccounted.length === 1 ? 'is' : 'are'} neither measured nor in its failures`);
    }
    if (!s.json.complete) {
      if (unaccounted.length === 0) problems.push(`shard: ${s.base} says complete: false but every repo it expected was measured or failed`);
      for (const n of unaccounted) if (!stoppedBefore.has(n)) stoppedBefore.set(n, s.base);
    }
  }

  const counts = { repos: repos.length, measured: 0, fail: 0, notChecked: 0, environment: 0, live: 0 };
  const rows = repos.map((repo) => {
    const bound = boundOf(repo);
    const hits = measuredIn.get(repo.name) || [];
    const nc = (line) => {
      notChecked.push(line);
      counts.notChecked += 1;
      return { name: repo.name, state: 'NOT CHECKED', blocking: null, bound: bound.text, environment: null, live: null, shard: null };
    };
    if (hits.length === 0) {
      const why = reasons.get(repo.name)
        || (stoppedBefore.has(repo.name)
          ? `${stoppedBefore.get(repo.name)} stopped before it (complete: false — the step timed out or crashed mid-corpus)`
          : null)
        || (expectedIn.has(repo.name)
          ? `${expectedIn.get(repo.name).join(', ')} expected it and recorded no reason (the shard stopped before it: a step timeout, or a JSON written early)`
          : (unreadable.length
            ? `no readable shard expected it (${unreadable.join(', ')} could not be read)`
            : 'no shard expected it (the shard count or the manifest changed between the shards and this verdict)'));
      return nc(`repo: ${repo.name} was not measured by any shard — ${why}`);
    }
    if (hits.length > 1) problems.push(`shard: ${repo.name} was measured by ${hits.length} shards (${hits.map((h) => h.base).join(', ')}) — the split is not one measurement`);
    const { base, row } = hits[0];
    if (row.sha !== repo.sha) return nc(`repo: ${repo.name} was measured at ${row.sha} by ${base}, the manifest pins ${repo.sha} — a different commit is not this one`);
    if (typeof row.blocking !== 'number' || !Number.isFinite(row.blocking)) return nc(`repo: ${repo.name}: ${base} carries no blocking count`);
    // A repo with planted vulnerabilities (manifest `planted`) is judged per
    // vulnerability as well as by its floor: a row without that judgement
    // did not measure what the manifest asks (an older script), never a pass.
    const planted = row.planted;
    if (repo.planted && !(planted && Array.isArray(planted.present) && Array.isArray(planted.missing))) {
      return nc(`repo: ${repo.name}: ${base} carries no planted-vulnerability judgement, and the manifest plants ${repo.planted}`);
    }
    counts.measured += 1;
    const environment = typeof row.environmentFindings === 'number' ? row.environmentFindings : null;
    const live = typeof row.liveAdvisories === 'number' ? row.liveAdvisories : null;
    counts.environment += environment || 0;
    counts.live += live || 0;
    let ok = true;
    if (bound.kind === 'ceiling') ok = row.blocking <= bound.value;
    else if (bound.kind === 'floor') ok = row.blocking >= bound.value;
    const lostPlanted = repo.planted ? planted.missing : [];
    const countOk = ok;
    if (lostPlanted.length) ok = false;
    const shardBound = typeof row.ceiling === 'number' ? `ceiling ${row.ceiling}` : (typeof row.floor === 'number' ? `floor ${row.floor}` : '-');
    if (typeof row.ok === 'boolean' && row.ok !== ok) {
      problems.push(`shard: ${repo.name}: ${base} judged it ${row.ok ? 'ok' : 'FAIL'} against ${shardBound}, the manifest says ${bound.text} — the shard ran on a different manifest`);
    }
    if (!ok) {
      counts.fail += 1;
      if (!countOk) failures.push(`${repo.name}: ${row.blocking} blocking, ${bound.text} (${base})`);
      if (lostPlanted.length) {
        failures.push(`${repo.name}: planted vulnerabilit${lostPlanted.length === 1 ? 'y' : 'ies'} no longer firing on their own line: `
          + `${lostPlanted.map((x) => `${x.id} (${x.file}:${x.line})`).join(', ')} (${base})`);
      }
    }
    return { name: repo.name, state: ok ? 'ok' : 'FAIL', blocking: row.blocking, bound: bound.text, environment, live, shard: base };
  });

  const ok = failures.length === 0 && notChecked.length === 0 && problems.length === 0;
  return { ok, rows, failures, notChecked, problems, counts };
}

/**
 * The text the workflow prints: the table, then the failures, the NOT
 * CHECKED lines, the problems, and one verdict line.
 * @param {ReturnType<typeof verdict>} v
 * @returns {string}
 */
function render(v) {
  const cell = (x) => (x === null || x === undefined ? '-' : String(x));
  const head = ['repo', 'blocking', 'bound', 'verdict', 'environment', 'live'];
  const table = [head, ...v.rows.map((r) => [r.name, cell(r.blocking), r.bound, r.state, cell(r.environment), cell(r.live)])];
  const widths = head.map((_, i) => Math.max(...table.map((row) => row[i].length)));
  const lines = table.map((row) => row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i]))).join('  ').trimEnd());
  if (v.failures.length) {
    lines.push(`failures (${v.failures.length}): a rule fired past its ceiling, recall fell under its floor, or a planted vulnerability stopped firing`);
    for (const f of v.failures) lines.push(`  - ${f}`);
  }
  if (v.notChecked.length) {
    lines.push(`NOT CHECKED (${v.notChecked.length}): repos no shard measured — not a pass`);
    for (const l of v.notChecked) lines.push(`  - ${l}`);
  }
  if (v.problems.length) {
    lines.push(`problems (${v.problems.length}): the shard set is not one measurement of the manifest`);
    for (const p of v.problems) lines.push(`  - ${p}`);
  }
  const c = v.counts;
  if (v.ok) {
    lines.push(`PRECISION VERDICT: GREEN — ${c.measured} of ${c.repos} repos measured, every one within its bound; ${c.environment} environment and ${c.live} live findings printed, not judged`);
  } else {
    lines.push(`PRECISION VERDICT: RED — ${c.fail} FAIL, ${c.notChecked} NOT CHECKED${v.problems.length ? `, ${v.problems.length} problem(s)` : ''} (${c.measured} of ${c.repos} repos measured)`);
  }
  return lines.join('\n');
}

const USAGE = 'usage: precision-verdict.js [--manifest <real-world.json>] [--not-checked-file <path>] <shard-1.json> [<shard-2.json> …]';

/**
 * `precision-verdict.js [--manifest <file>] [--not-checked-file <path>]
 * <shard.json>…`: prints the table and the verdict line; with the option,
 * also appends each NOT CHECKED line to that file (the workflow's
 * not-checked.txt, same `<area>: <sentence>` shape as e2e-summary.js), so
 * the verdict step names a gap as a gap and not as a FAIL.
 * @param {string[]} argv
 * @param {{stdout?: (s: string) => void, stderr?: (s: string) => void}} [io]
 * @returns {number} exit code
 */
function main(argv, io = {}) {
  const stdout = io.stdout || ((s) => process.stdout.write(`${s}\n`));
  const stderr = io.stderr || ((s) => process.stderr.write(`${s}\n`));
  const args = [...argv];
  let manifestPath = DEFAULT_MANIFEST;
  const at = args.indexOf('--manifest');
  if (at >= 0) {
    manifestPath = args[at + 1];
    if (!manifestPath) { stderr(USAGE); return 2; }
    args.splice(at, 2);
  }
  let notCheckedFile = null;
  const nc = args.indexOf('--not-checked-file');
  if (nc >= 0) {
    notCheckedFile = args[nc + 1];
    if (!notCheckedFile) { stderr(USAGE); return 2; }
    args.splice(nc, 2);
  }
  if (args.length === 0) { stderr(USAGE); return 2; }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.resolve(manifestPath), 'utf8'));
  } catch (err) {
    stderr(`precision-verdict: cannot read manifest ${manifestPath}: ${err && err.message ? err.message : err}`);
    return 2;
  }
  const v = verdict({ manifest, shards: args.map((f) => readShard(path.resolve(f))) });
  stdout(render(v));
  if (notCheckedFile && v.notChecked.length > 0) {
    try {
      fs.appendFileSync(path.resolve(notCheckedFile), `${v.notChecked.join('\n')}\n`);
    } catch (err) {
      stderr(`precision-verdict: cannot append to ${notCheckedFile}: ${err && err.message ? err.message : err}`);
      return 2;
    }
  }
  return v.ok ? 0 : 1;
}

module.exports = { verdict, render, main, readShard, DEFAULT_MANIFEST };

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}
