#!/usr/bin/env node
'use strict';
/**
 * Generates website/app/data/pack-specimens.json: real runs of each audit pack
 * over public open-source checkouts, for the /packs page. Dated evidence, so
 * it is only ever produced by this script and never edited by hand.
 *
 * Usage:
 *   node scripts/generate-pack-specimens.js --repos <dir> [--repos <dir> ...] [--out <file>]
 *   node scripts/generate-pack-specimens.js --check [--file <file>]
 *
 * Each directory given to --repos holds one checkout per subdirectory. Only a
 * checkout with a git origin is used (a run must cite its upstream and commit).
 * `--check` validates the shape of the committed file; it does not re-run.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync, execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DEFAULT_FILE = path.join(ROOT, 'website', 'app', 'data', 'pack-specimens.json');
const CATALOG = path.join(ROOT, 'website', 'app', 'data', 'pack-catalog.json');
const VERDICTS = ['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED'];
const MAX_PER_PACK = 3;

function git(dir, args) {
  try {
    return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return '';
  }
}

function discoverRepos(dirs) {
  const seen = new Set();
  const repos = [];
  for (const dir of dirs) {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const url = git(full, ['remote', 'get-url', 'origin']).replace(/\.git$/, '');
      const sha = git(full, ['rev-parse', 'HEAD']);
      if (!url || !sha || seen.has(url)) continue;
      if (/vercel/i.test(url) || /vercel/i.test(name)) continue;
      seen.add(url);
      repos.push({ name, dir: full, url, sha });
    }
  }
  return repos;
}

function runPack(pack, repo) {
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js'), repo.dir, `--profile=${pack.id}`, '--format=json'],
    { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
  const seconds = Math.round((Date.now() - started) / 100) / 10;
  let j;
  try { j = JSON.parse(r.stdout); } catch { return null; }
  if (!j || !VERDICTS.includes(j.verdict) || !j.summary) return null;
  const row = {
    repo: repo.name, url: repo.url, sha: repo.sha, verdict: j.verdict,
    filesRead: j.summary.filesScanned, blocking: j.summary.blockingCount,
    advisory: j.summary.advisoryCount, notChecked: j.summary.notCheckedCount, seconds,
  };
  row.exitCode = j.exitCode;
  if (row.blocking + row.advisory > 0) row.sample = sarifSample(pack, repo);
  if (j.verdict === 'NOT CHECKED') {
    row.reason = row.filesRead === 0
      ? `None of the files this pack reads were found (it reads: ${pack.inputs.join(', ')}).`
      : `Read ${row.filesRead} files and reported NOT CHECKED; the run does not say which input was missing.`;
  }
  return row;
}

/** Up to two real results from the pack's own SARIF output, quoted as the report states them. */
function sarifSample(pack, repo) {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-specimen-'));
  try {
    spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'lib', 'first-party-audit-cli.js'), repo.dir, `--profile=${pack.id}`, '--format=sarif', `--out-dir=${out}`],
      { encoding: 'utf8', timeout: 180000, maxBuffer: 64 * 1024 * 1024 });
    const sarif = JSON.parse(fs.readFileSync(path.join(out, 'report.sarif.json'), 'utf8'));
    // Only findings on a real file of the scanned repository, and never a framework claim we do not sell.
    const real = (sarif.runs[0].results || []).filter((x) => {
      const uri = x.locations && x.locations[0] && x.locations[0].physicalLocation.artifactLocation.uri;
      return uri && fs.existsSync(path.join(repo.dir, uri)) && !/SOC\s?2|vercel/i.test(x.message.text);
    });
    return real.slice(0, 2).map((x) => {
      const loc = x.locations[0].physicalLocation;
      return {
        ruleId: x.ruleId, level: x.level, path: loc.artifactLocation.uri, line: loc.region.startLine,
        message: x.message.text, basis: (x.properties || {}).policyBasis || null,
      };
    });
  } catch {
    return undefined;
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
}

/**
 * Up to three rows: the run with the most findings, then a PASSED run when
 * there is one, then the rest; one NOT CHECKED row is kept in view whenever
 * one exists, so a gap is never hidden.
 */
function pick(rows) {
  const checked = rows.filter((r) => r.verdict !== 'NOT CHECKED')
    .sort((x, y) => (y.blocking + y.advisory) - (x.blocking + x.advisory) || y.filesRead - x.filesRead || (x.repo < y.repo ? -1 : 1));
  const unchecked = rows.filter((r) => r.verdict === 'NOT CHECKED').sort((x, y) => y.filesRead - x.filesRead || (x.repo < y.repo ? -1 : 1));
  const chosen = [];
  if (checked[0]) chosen.push(checked[0]);
  const passed = checked.find((r) => r.verdict === 'PASSED' && !chosen.includes(r));
  if (passed) chosen.push(passed);
  for (const r of checked) if (chosen.length < MAX_PER_PACK && !chosen.includes(r)) chosen.push(r);
  if (unchecked.length) {
    if (chosen.length >= MAX_PER_PACK) chosen.pop();
    chosen.push(unchecked[0]);
  }
  for (const r of unchecked) if (chosen.length < MAX_PER_PACK && !chosen.includes(r)) chosen.push(r);
  return chosen;
}

/** One specimen: the commit sha sits on its own line so a 40-hex value is not read as a key inside a long line. */
function row(r) {
  const { repo, url, sha, ...rest } = r;
  const tail = JSON.stringify(rest).slice(1, -1);
  return `      {"repo":${JSON.stringify(repo)},"url":${JSON.stringify(url)},\n       "sha":${JSON.stringify(sha)}${tail ? `,\n       ${tail}` : ''}}`;
}

/** Compact layout: top-level keys indented, one specimen object per line (reviewable, under the prSize ceiling). */
function serialize(data) {
  const { specimens, ...head } = data;
  const lines = Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  const packs = Object.entries(specimens).map(([id, rows]) => `    ${JSON.stringify(id)}: [\n${rows.map((r) => row(r)).join(',\n')}\n    ]`);
  lines.push(`  "specimens": {\n${packs.join(',\n')}\n  }`);
  return `{\n${lines.join(',\n')}\n}\n`;
}

function validate(data, catalogIds) {
  const errs = [];
  if (!data || typeof data !== 'object') return ['file is not an object'];
  if (!Number.isFinite(Date.parse(data.measuredAt))) errs.push('measuredAt is not an ISO date');
  if (!/^[0-9a-f]{7,40}$/.test(String(data.gatetestCommit))) errs.push('gatetestCommit is not a git sha');
  for (const [id, rows] of Object.entries(data.specimens || {})) {
    if (!catalogIds.includes(id)) errs.push(`specimens for unknown pack ${id}`);
    if (!Array.isArray(rows) || rows.length > MAX_PER_PACK) errs.push(`${id}: expected at most ${MAX_PER_PACK} rows`);
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r.repo || !/^https:\/\//.test(r.url || '')) errs.push(`${id}: row without repo or upstream url`);
      if (/vercel/i.test(r.repo || '') || /vercel/i.test(r.url || '')) errs.push(`${id}/${r.repo}: public specimen must not name Vercel`);
      if (!/^[0-9a-f]{7,40}$/.test(String(r.sha))) errs.push(`${id}/${r.repo}: sha missing`);
      if (!VERDICTS.includes(r.verdict)) errs.push(`${id}/${r.repo}: verdict ${r.verdict} not in the four-state set`);
      if (r.verdict === 'NOT CHECKED' && !r.reason) errs.push(`${id}/${r.repo}: NOT CHECKED without a reason`);
      for (const x of Array.isArray(r.sample) ? r.sample : []) {
        if (!x.ruleId || !x.path || !Number.isInteger(x.line) || !x.message) errs.push(`${id}/${r.repo}: sample without rule, location or message`);
        if (/vercel/i.test(x.message || '')) errs.push(`${id}/${r.repo}: sample message must not name Vercel`);
      }
      for (const k of ['filesRead', 'blocking', 'advisory', 'notChecked', 'seconds']) {
        if (!Number.isFinite(r[k])) errs.push(`${id}/${r.repo}: ${k} is not a number`);
      }
    }
  }
  return errs;
}

function main(argv) {
  const all = (name) => argv.flatMap((a, i) => (a === name ? [argv[i + 1]] : []));
  const one = (name) => all(name)[0] || null;
  const catalog = JSON.parse(fs.readFileSync(CATALOG, 'utf8')).packs;
  if (argv.includes('--reserialize')) {
    // Re-serialises the committed file in the compact layout without re-measuring: numbers and measuredAt are untouched.
    const file = path.resolve(one('--file') || DEFAULT_FILE);
    fs.writeFileSync(file, serialize(JSON.parse(fs.readFileSync(file, 'utf8'))));
    return 0;
  }
  if (argv.includes('--check')) {
    const file = path.resolve(one('--file') || DEFAULT_FILE);
    let data;
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { process.stderr.write(`pack-specimens: cannot read ${file}: ${e.message}\n`); return 1; }
    const errs = validate(data, catalog.map((p) => p.id));
    if (errs.length) { process.stderr.write(`pack-specimens: ${errs.join('\n')}\n`); return 1; }
    return 0;
  }
  const dirs = all('--repos').map((d) => path.resolve(d));
  if (!dirs.length) { process.stderr.write('pack-specimens: pass --repos <dir>\n'); return 2; }
  const repos = discoverRepos(dirs);
  const specimens = {};
  for (const pack of catalog) {
    const rows = repos.map((repo) => runPack(pack, repo)).filter(Boolean);
    specimens[pack.id] = pick(rows);
  }
  const data = { generatedFrom: 'bin/gatetest-audit.js over public open-source checkouts', measuredAt: new Date().toISOString(), gatetestCommit: git(ROOT, ['rev-parse', 'HEAD']), specimens };
  const errs = validate(data, catalog.map((p) => p.id));
  if (errs.length) { process.stderr.write(`pack-specimens: ${errs.join('\n')}\n`); return 1; }
  fs.writeFileSync(path.resolve(one('--out') || DEFAULT_FILE), serialize(data));
  process.stdout.write(`wrote specimens for ${Object.keys(specimens).length} packs from ${repos.length} repos\n`);
  return 0;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));
module.exports = { validate, pick, VERDICTS, serialize };
