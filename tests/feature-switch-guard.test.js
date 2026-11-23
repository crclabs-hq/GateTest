'use strict';
/**
 * Feature-switch guard ("Built means on", CLAUDE.md ALWAYS-ON MODE; Craig 2026-11-19).
 *
 * A feature that ships OFF until an environment variable is set is how finished work stays unused.
 * This test makes every such switch a recorded decision:
 *
 *   1. A line in shipped code (src, bin, lib, website/app, scripts) that reads the environment and
 *      compares it to an enabling literal ('1', 'true', 'on', 'yes', 'enabled', 'separate', 'all')
 *      must carry, on the same line or the line above:
 *        // off-by-default: <YYYY-MM-DD> <reason>     the feature stays off, and why
 *      or, for a switch whose set value TURNS A FEATURE OFF (the feature is on by default):
 *        // opt-out-switch: <reason>
 *      Names that say they restrict (a NO, DISABLE, SKIP, OFFLINE, KILL, PAUSED or OPT token) and
 *      environment detection (GITHUB_ACTIONS, CI) are not switches of this kind.
 *   2. Every env-var row in docs/ops/FEATURE-SWITCHES.md that stays off (class b, c, d, e) names a
 *      file that exists and mentions the variable, and the code line that names it is annotated.
 *
 * Control pair (Doctrine 3): the fixtures below prove the scanner fires on an unannotated switch and
 * stays quiet on an annotated one, on an opt-out, and on environment detection.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const ROOTS = ['src', 'bin', 'lib', 'website/app', 'scripts'];
const EXT = /\.(?:js|cjs|mjs|ts|tsx)$/;
const SKIP_DIRS = new Set(['node_modules', '.next', '.git']);
const DOC = 'docs/ops/FEATURE-SWITCHES.md';

const ENABLING = '[\'"](?:1|true|on|yes|enabled|separate|all)[\'"]';
const COMPARES_TO_ENABLING = new RegExp(`(?:===?|!==?)\\s*${ENABLING}`);
const READS_ENV = /\bprocess\.env\b|\benv\b|\bENV\b/;
const MARKER = /(?:off-by-default:\s*\d{4}-\d{2}-\d{2}\s+\S|opt-out-switch:\s*\S)/;
const RESTRICTING_TOKENS = new Set(['NO', 'DISABLE', 'DISABLED', 'SKIP', 'OFFLINE', 'KILL', 'PAUSED', 'OPT']);
const ENVIRONMENT_DETECTION = new Set(['GITHUB_ACTIONS', 'CI', 'GITLAB_CI', 'NODE_ENV', 'TF_BUILD']);

function isCommentOnly(line) {
  return /^\s*(?:\/\/|\*|\/\*)/.test(line);
}

/** An identifier on the line that says the switch restricts, or names the environment rather than a feature. */
function exempt(line) {
  const names = line.match(/\b[A-Z][A-Z0-9_]{1,}\b/g) || [];
  return names.some((n) => ENVIRONMENT_DETECTION.has(n) || n.split('_').some((t) => RESTRICTING_TOKENS.has(t)));
}

/** Line numbers (1-based) of off-by-default switches in `text` that carry no marker. Pure, so the control pair can feed it fixtures. */
function unannotatedSwitches(text) {
  const lines = text.split('\n');
  const found = [];
  lines.forEach((line, i) => {
    if (isCommentOnly(line) || !READS_ENV.test(line) || !COMPARES_TO_ENABLING.test(line)) return;
    if (exempt(line)) return;
    if (MARKER.test(line) || (i > 0 && MARKER.test(lines[i - 1]))) return;
    found.push(i + 1);
  });
  return found;
}

function* shippedFiles(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return;
  for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
    if (SKIP_DIRS.has(e.name)) continue;
    const rel = path.posix.join(dir, e.name);
    if (e.isDirectory()) yield* shippedFiles(rel);
    else if (EXT.test(e.name) && !/\.test\./.test(e.name)) yield rel;
  }
}

test('control: an unannotated off-by-default env switch is found', () => {
  assert.deepEqual(unannotatedSwitches("if (process.env.GATETEST_NEW_THING === '1') run();"), [1]);
  assert.deepEqual(unannotatedSwitches("const on = env.FEATURE_X !== 'true' ? 0 : 1;"), [1]);
  assert.deepEqual(unannotatedSwitches("const a = 1;\nif (env[FLAG_ENV] === 'on') {}"), [2]);
});

test('control: an annotated switch, an opt-out, an environment check and a comment stay quiet', () => {
  const annotatedAbove = "// off-by-default: 2026-11-19 needs the box wiring (class d)\nif (process.env.GATETEST_NEW_THING === '1') run();";
  const annotatedSame = "if (process.env.GATETEST_NEW_THING === '1') run(); // off-by-default: 2026-11-19 needs a key Craig holds";
  const optOut = "// opt-out-switch: a restriction, the feature stays on\nif (process.env.GATETEST_THING === '1') skip();";
  assert.deepEqual(unannotatedSwitches(annotatedAbove), []);
  assert.deepEqual(unannotatedSwitches(annotatedSame), []);
  assert.deepEqual(unannotatedSwitches(optOut), []);
  assert.deepEqual(unannotatedSwitches("if (process.env.GATETEST_NO_TELEMETRY === '1') return;"), []);
  assert.deepEqual(unannotatedSwitches("const off = env.GATETEST_DISABLE_CLI_ENGINE === '1';"), []);
  assert.deepEqual(unannotatedSwitches("if (process.env.GITHUB_ACTIONS === 'true') annotate();"), []);
  assert.deepEqual(unannotatedSwitches("// process.env.X === '1' is described here\n * env.Y === 'true'"), []);
});

test('control: a marker needs a date and a reason, and a marker two lines up does not count', () => {
  assert.deepEqual(unannotatedSwitches("// off-by-default:\nif (process.env.X_FLAG === '1') {}"), [2]);
  assert.deepEqual(unannotatedSwitches("// off-by-default: 2026-11-19 why\nconst gap = 1;\nif (process.env.X_FLAG === '1') {}"), [3]);
});

test('every off-by-default env switch in shipped code is annotated', () => {
  const missing = [];
  let scanned = 0;
  for (const root of ROOTS) {
    for (const rel of shippedFiles(root)) {
      scanned++;
      for (const n of unannotatedSwitches(fs.readFileSync(path.join(ROOT, rel), 'utf8'))) missing.push(`${rel}:${n}`);
    }
  }
  assert.ok(scanned > 500, `the scan walked only ${scanned} files: the roots moved, so this guard would pass on nothing`);
  assert.deepEqual(missing, [],
    `unannotated off-by-default switches (turn the feature on, or add "// off-by-default: <YYYY-MM-DD> <reason>" above the line and a row in ${DOC}):\n  ${missing.join('\n  ')}`);
});

/** Rows of the switch table: | `NAME` | `file:line` | before -> after | class | why | */
function docRows() {
  const text = fs.readFileSync(path.join(ROOT, DOC), 'utf8');
  const rows = [];
  for (const line of text.split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 7 || !/^`[^`]+`$/.test(cells[1]) || !/^`[^`]+`$/.test(cells[2])) continue;
    rows.push({ name: cells[1].slice(1, -1), file: cells[2].slice(1, -1).replace(/:\d+(?:-\d+)?$/, ''), cls: cells[4].replace(/\*/g, '').trim() });
  }
  return rows;
}

test('the switch table lists real files, and every env switch it keeps off is annotated in code', () => {
  const rows = docRows();
  assert.ok(rows.length >= 15, `${DOC} lists only ${rows.length} switches`);
  const problems = [];
  for (const row of rows) {
    const abs = path.join(ROOT, row.file);
    if (!fs.existsSync(abs)) { problems.push(`${row.name}: ${row.file} does not exist`); continue; }
    if (!/^[bcde]\b/.test(row.cls) || !/^[A-Z][A-Z0-9_]{3,}$/.test(row.name)) continue;
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    const code = lines.map((l, i) => [l, i]).filter(([l]) => l.includes(row.name) && !isCommentOnly(l));
    if (code.length === 0) { problems.push(`${row.name}: ${row.file} has no code line that names it`); continue; }
    const annotated = code.some(([l, i]) => MARKER.test(l) || (i > 0 && MARKER.test(lines[i - 1])));
    if (!annotated) problems.push(`${row.name}: no "off-by-default:" marker on or above a line of ${row.file} that names it`);
  }
  assert.deepEqual(problems, []);
});

test('every row of the switch table has a class', () => {
  const bad = docRows().filter((r) => !/^(?:a|b|c|d|e|on)\b/.test(r.cls)).map((r) => `${r.name}: "${r.cls}"`);
  assert.deepEqual(bad, []);
});
