#!/usr/bin/env node
/**
 * generate-home-proof.js — the measured scan the home page shows.
 *
 * Craig 2026-11-16: public pages show only real, reproducible data. The home
 * page's "Held at the gate" section is a real scan of OWASP NodeGoat at a
 * pinned commit, run with this repo's own engine. This script runs it, reads
 * the JSON report, and writes website/app/data/home-proof.json, which the
 * page imports. Nothing in that file is typed by hand.
 *
 * What it records:
 *   - the scan: files, checks, passed, found, not checked, blocking, and the
 *     median wall-clock of three runs (it varies by machine; the page says so)
 *   - five featured findings: their text is the engine's own message
 *   - the ssrf finding with its fix text, and the source lines it points at
 *   - the one example per answer: passed, found, not checked
 *   - the package facts the numbers plate shows (dependencies, licence, size)
 *
 * It refuses to write when a featured finding is missing or a measurement
 * cannot be read: a stale or partial file is worse than none (Doctrine #1).
 *
 * Usage:
 *   node scripts/generate-home-proof.js                  # clone, scan, write
 *   node scripts/generate-home-proof.js --nodegoat DIR   # use a checkout at the pinned commit
 *   node scripts/generate-home-proof.js --dry-run        # print, do not write
 */
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const OUT_PATH = path.join(ROOT, 'website', 'app', 'data', 'home-proof.json');
const REPO = 'https://github.com/OWASP/NodeGoat';
const COMMIT = 'c5cb68a';
const RUNS = 3;

/** The five findings the page shows, chosen by rule and file (an editorial pick, measured text). */
const FEATURED = [
  { ruleId: 'ssrf:tainted-url', file: 'app/routes/research.js', line: 16 },
  { ruleId: 'taint:sink:eval', file: 'app/routes/contributions.js', line: 32 },
  { ruleId: 'secret-rotation:stale:private-key', file: 'artifacts/cert/server.key', line: 1 },
  { ruleId: 'redos:nested-quantifier', file: 'app/routes/profile.js', line: 59 },
  { ruleId: 'log-pii:log-injection', file: 'app/routes/session.js', line: 64 },
];

// ── pure helpers (unit-tested) ─────────────────────────────────────────

function median(nums) {
  const s = [...nums].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

/** The engine's message without its "file:line " prefix or the explanation after an em dash. Backticks stay: the page renders them as code. */
function shortTitle(message) {
  const text = String(message)
    .replace(/^\S+:\d+\s+/, '')
    .split(' — ')[0]
    .trim();
  return /^[a-z]/.test(text) && !/^[a-z]+[A-Z]/.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function parseFileCount(stderr) {
  const m = /Scanning (\d+) files? in/.exec(String(stderr));
  if (!m) throw new Error('the engine did not print its "Scanning N files" line; cannot read the file count');
  return Number(m[1]);
}

/** "✗ 14 issues are blocking this commit." -> the sentence, without the glyph. */
function parseBlockingLine(stdout) {
  const m = /(\d+) issues? (?:is|are) blocking this commit\./.exec(String(stdout));
  if (!m) throw new Error('the engine did not print its "N issues are blocking this commit" line');
  return { count: Number(m[1]), line: m[0] };
}

function pickFindings(issues, featured) {
  return featured.map((f) => {
    const hit = issues.find((i) => i.ruleId === f.ruleId && i.file === f.file && i.line === f.line && i.blocking);
    if (!hit) throw new Error(`featured finding not in this scan: ${f.ruleId} at ${f.file}:${f.line}`);
    return { ruleId: hit.ruleId, module: hit.module, file: hit.file, line: hit.line, title: shortTitle(hit.message), message: hit.message, fix: hit.suggestion || null };
  });
}

/** The clean pass to point at: a preferred module when it passed with no finding, else the first one that did. */
function pickPassed(report, prefer = ['importCycle', 'raceCondition']) {
  const withFindings = new Set(report.issues.map((i) => i.module));
  const clean = report.modules.list.filter((m) => m.status === 'passed' && !withFindings.has(m.module));
  const hit = clean.find((m) => prefer.includes(m.module)) || clean[0];
  if (!hit) throw new Error('no module passed cleanly in this scan');
  return { module: hit.module };
}

/** What the engine says it did not run in this suite, read from its own report. */
function pickNotChecked(report) {
  const named = (report.notChecked && report.notChecked[0]) || null;
  if (named) return { module: named.module || String(named), kind: 'not-checked', reason: named.reason || null };
  const d = report.deferred && report.deferred[0];
  if (!d) throw new Error('the scan reported nothing as not checked or deferred; the page needs a real example');
  return { module: d.module, kind: 'deferred', reason: d.reason, runsIn: d.runsIn };
}

function excerpt(text, from, to) {
  const lines = String(text).split(/\r?\n/);
  return lines.slice(from - 1, to).map((code, i) => ({ n: from + i, code }));
}

function npmFacts(pkg, unpackedBytes) {
  const scripts = pkg.scripts || {};
  return {
    version: pkg.version,
    license: pkg.license,
    node: pkg.engines && pkg.engines.node,
    runtimeDependencies: Object.keys(pkg.dependencies || {}).length,
    installScripts: ['preinstall', 'install', 'postinstall'].some((k) => scripts[k]),
    unpackedBytes,
  };
}

// ── measurement ────────────────────────────────────────────────────────

function runEngine(dir, extra) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'bin', 'gatetest.js'), '--suite', 'quick', '--offline', '--no-artifacts', ...extra], {
    cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GATETEST_NO_TELEMETRY: '1' },
  });
  return { stdout: r.stdout || '', stderr: r.stderr || '', status: r.status };
}

function checkout() {
  const given = process.argv.indexOf('--nodegoat');
  const dir = given > 0 ? path.resolve(process.argv[given + 1]) : fs.mkdtempSync(path.join(os.tmpdir(), 'nodegoat-'));
  if (given < 0) {
    for (const args of [['clone', '-q', REPO, dir], ['-C', dir, 'checkout', '-q', COMMIT]]) {
      const r = spawnSync('git', args, { encoding: 'utf8' });
      if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
    }
  }
  const head = spawnSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (head !== COMMIT) throw new Error(`NodeGoat is at ${head}, not the pinned ${COMMIT}`);
  return dir;
}

function unpackedSize(version) {
  const r = spawnSync('npm', ['view', `@gatetest/cli@${version}`, 'dist.unpackedSize'], { encoding: 'utf8' });
  const n = Number(String(r.stdout).trim());
  if (r.status !== 0 || !Number.isFinite(n) || n <= 0) throw new Error(`cannot read the published size of @gatetest/cli@${version} from npm`);
  return n;
}

function measure() {
  const dir = checkout();
  const runs = Array.from({ length: RUNS }, () => runEngine(dir, ['--json']));
  const report = JSON.parse(runs[0].stdout);
  const text = runEngine(dir, []);
  const blocking = parseBlockingLine(text.stdout);
  const ssrf = pickFindings(report.issues, FEATURED)[0];
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const src = fs.readFileSync(path.join(dir, ssrf.file), 'utf8');
  if (blocking.count !== report.counts.blocking) throw new Error('text and JSON runs disagree about the blocking count');
  return {
    generatedAt: new Date().toISOString(),
    source: 'scripts/generate-home-proof.js',
    note: 'Measured on a real run of this repo engine. Do not hand-edit: run the script.',
    engineVersion: report.version,
    target: { repo: REPO, commit: COMMIT, license: 'Apache-2.0', flags: '--suite quick --offline' },
    scan: {
      files: parseFileCount(runs[0].stderr),
      checks: report.modules.total,
      passed: report.modules.passed,
      found: report.modules.failed,
      notChecked: report.notCheckedModules.length,
      blocking: report.counts.blocking,
      durationMs: median(runs.map((r) => JSON.parse(r.stdout).duration)),
      durationRuns: RUNS,
      blockingLine: blocking.line,
    },
    findings: pickFindings(report.issues, FEATURED),
    ssrfExcerpt: { file: ssrf.file, line: ssrf.line, lines: excerpt(src, 14, 17) },
    examples: { passed: pickPassed(report), found: { ruleId: ssrf.ruleId, file: ssrf.file, line: ssrf.line }, notChecked: pickNotChecked(report), suite: report.suite },
    package: npmFacts(pkg, unpackedSize(pkg.version)),
  };
}

module.exports = { FEATURED, median, shortTitle, parseFileCount, parseBlockingLine, pickFindings, pickPassed, pickNotChecked, excerpt, npmFacts };

if (require.main === module) {
  const proof = measure();
  const json = `${JSON.stringify(proof, null, 2)}\n`;
  if (process.argv.includes('--dry-run')) process.stdout.write(json);
  else { fs.writeFileSync(OUT_PATH, json); process.stdout.write(`wrote ${path.relative(ROOT, OUT_PATH)}\n`); }
}
