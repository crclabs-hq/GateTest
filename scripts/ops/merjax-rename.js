#!/usr/bin/env node
'use strict';

/**
 * The Merjax rename ratchet (Craig 2026-11-10: the old host name goes everywhere, merjax.com is the name).
 * One home for the detector: tests/retired-names.test.js imports it, and `--write` regenerates the
 * baseline (config/merjax-rename-baseline.json), which may only shrink. A line carrying `retired-ok`
 * is a deliberate compatibility identifier and is not counted.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const REPO = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(REPO, 'config', 'merjax-rename.json');
const BASELINE_PATH = path.join(REPO, 'config', 'merjax-rename-baseline.json');

function loadConfig() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function globToRegExp(glob) {
  const esc = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const body = esc.replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0002').replace(/\*/g, '[^/]*');
  return new RegExp(`^${body.replace(/\u0001/g, '(?:.*/)?').replace(/\u0002/g, '.*')}$`);
}

const DATED_NAME_RE = /(?:^|[^\d])\d{4}-\d{2}-\d{2}(?:[^\d]|$)/;

function isExempt(file, config) {
  if ((config.counted || []).includes(file)) return false; // a live file inside an exempt folder
  if (config.exemptDatedNames && DATED_NAME_RE.test(path.posix.basename(file))) return true; // a dated record is evidence
  return config.exempt.some((g) => globToRegExp(g).test(file));
}

/** Occurrences in `text`, not counting lines that carry `retired-ok`. */
function countMentions(text, config) {
  const re = new RegExp(config.regex, `${config.flags || ''}g`);
  let n = 0;
  for (const line of text.split('\n')) {
    if (/retired-ok/i.test(line)) continue;
    const m = line.match(re);
    if (m) n += m.length;
  }
  return n;
}

function trackedFiles() {
  const out = execFileSync('git', ['ls-files', '-z'], { cwd: REPO, maxBuffer: 1 << 28 }).toString('utf8');
  return out.split('\0').filter(Boolean);
}

function isText(buf) {
  return !buf.subarray(0, 8000).includes(0);
}

/** { file: count } for every non-exempt tracked text file with at least one mention. */
function measure(files = trackedFiles(), config = loadConfig()) {
  const counts = {};
  for (const f of files) {
    if (isExempt(f, config)) continue;
    let buf;
    try { buf = fs.readFileSync(path.join(REPO, f)); } catch { continue; }
    if (!isText(buf)) continue;
    const n = countMentions(buf.toString('utf8'), config);
    if (n > 0) counts[f] = n;
  }
  return counts;
}

/** Violations of the ratchet: a new file with a mention, or a file whose count rose. */
function compare(current, baseline) {
  const bad = [];
  for (const [f, n] of Object.entries(current)) {
    const was = baseline[f] || 0;
    if (n > was) bad.push({ file: f, was, now: n });
  }
  return bad;
}

function loadBaseline() {
  return JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8')).files;
}

function render(counts) {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => (a < b ? -1 : 1)));
  const total = Object.values(sorted).reduce((a, b) => a + b, 0);
  return `${JSON.stringify({ generated: 'node scripts/ops/merjax-rename.js --write', total, files: sorted }, null, 1)}\n`;
}

function main() {
  const current = measure();
  if (process.argv.includes('--write')) {
    const first = !fs.existsSync(BASELINE_PATH);
    const bad = first ? [] : compare(current, loadBaseline());
    if (bad.length) {
      process.stderr.write(`refusing to raise the baseline: ${JSON.stringify(bad)}\n`);
      process.exit(1);
    }
    fs.writeFileSync(BASELINE_PATH, render(current));
  }
  const total = Object.values(current).reduce((a, b) => a + b, 0);
  process.stdout.write(`${total} mentions in ${Object.keys(current).length} files\n`);
}

if (require.main === module) main();

module.exports = { measure, compare, countMentions, isExempt, loadConfig, loadBaseline, render, BASELINE_PATH };
