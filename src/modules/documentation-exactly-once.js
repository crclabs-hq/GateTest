'use strict';
/**
 * documentation:exactly-once — a repo-configured "this marker appears exactly
 * once" rule for a single-source-of-truth document (issue 21430, item 6: a
 * status document held five "PRODUCTION GROUND TRUTH" banners naming two
 * different commits after merges kept both sides).
 *
 * `.gatetest.json`:
 *   "modules": { "documentation": { "exactlyOnce": [
 *     { "file": "docs/STATUS.md", "startsWith": "> **PRODUCTION GROUND TRUTH", "label": "banner" }
 *   ] } }
 *
 * Exactly one of `startsWith`, `contains`, `equals` (a literal of 1 to 300
 * characters) per entry; no regular expression is ever compiled from
 * repository config (it is attacker-controlled in a hosted scan, and no guard
 * bounds a backtracking pattern). Lines are compared as plain text after
 * trimming trailing whitespace; leading whitespace is significant. Lines inside
 * a CLOSED code fence are ignored (an unclosed fence is not a fence). 1 passes;
 * 0 or more than 1 is an error naming line numbers only. The file must resolve,
 * through symlinks, inside the repository. Anything unusable is NOT CHECKED
 * with the reason; no configuration means nothing is done and nothing said.
 */
const fs = require('fs');
const path = require('path');

const MAX_LITERAL = 300;
const MAX_LINE = 2000;
const MAX_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 100;
const MODES = ['startsWith', 'contains', 'equals'];
const USE_HINT = 'use startsWith, contains or equals';

/** The one matcher an entry asks for, or why it cannot be used. */
function matcherOf(e) {
  if ('pattern' in e) return { reason: `the "pattern" key is no longer accepted: ${USE_HINT}` };
  const used = MODES.filter((k) => k in e);
  if (used.length !== 1) return { reason: USE_HINT };
  const lit = e[used[0]];
  if (typeof lit !== 'string' || lit.length === 0 || lit.length > MAX_LITERAL) {
    return { reason: `${used[0]} must be a string of 1 to ${MAX_LITERAL} characters` };
  }
  const test = {
    startsWith: (l) => l.startsWith(lit),
    contains: (l) => l.includes(lit),
    equals: (l) => l === lit,
  }[used[0]];
  return { test, mode: used[0] };
}

/** Index of the line closing a fence opened at `i`, or -1 (then it is no fence). */
function fenceEnd(lines, i, fence) {
  for (let j = i + 1; j < lines.length; j++) {
    const m = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(lines[j]);
    if (m && m[1][0] === fence[0] && m[1].length >= fence.length) return j;
  }
  return -1;
}

/** Lines outside closed fences, trailing whitespace trimmed, as {n, text}; computed once per file. */
function visibleLines(content) {
  const out = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].replace(/\s+$/, '');
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (f) {
      const end = fenceEnd(lines, i, f[1]);
      if (end > 0) { i = end; continue; }
    }
    if (l.length <= MAX_LINE) out.push({ n: i + 1, text: l });
  }
  return out;
}

function entriesOf(config) {
  let mc = {};
  try {
    if (config && typeof config.getModuleConfig === 'function') mc = config.getModuleConfig('documentation');
    else if (config && config.modules) mc = config.modules.documentation;
  } catch { mc = {}; }
  return mc && Array.isArray(mc.exactlyOnce) ? mc.exactlyOnce : [];
}

// One reason for every way a configured path fails to resolve to a readable
// file inside the repository. The configuration is untrusted in a hosted
// scan: distinct reasons for "missing" and "outside" would let it probe which
// paths exist on the scanner host.
const UNREADABLE = 'the file is missing, unreadable or outside the repository';

/** Read `rel` only if it really lives inside the repository (symlinks resolved). */
function readInside(projectRoot, rel, seen) {
  if (!rel || path.isAbsolute(rel)) return { reason: UNREADABLE };
  const root = path.resolve(projectRoot);
  const lexical = path.resolve(root, rel);
  if (!lexical.startsWith(root + path.sep)) return { reason: UNREADABLE };
  let real;
  let realRoot;
  try {
    realRoot = fs.realpathSync(root);
    real = fs.realpathSync(lexical);
  } catch { return { reason: UNREADABLE }; }
  if (!real.startsWith(realRoot + path.sep)) return { reason: UNREADABLE };
  try {
    const st = fs.statSync(real);
    if (!st.isFile()) return { reason: 'the path is not a regular file' };
    if (st.size > MAX_BYTES) return { reason: 'the file is over 5 MB' };
    if (!seen.has(real)) seen.set(real, visibleLines(fs.readFileSync(real, 'utf-8')));
    return { lines: seen.get(real) };
  } catch { return { reason: UNREADABLE }; }
}

/** @param {object} mod DocumentationModule (supplies `_notChecked`) */
function checkExactlyOnce(mod, projectRoot, result, config) {
  const entries = entriesOf(config);
  const seen = new Map(); // real path -> visible lines: each file is read and split once
  entries.slice(0, MAX_ENTRIES).forEach((entry, idx) => {
    const e = entry && typeof entry === 'object' ? entry : {};
    const rel = typeof e.file === 'string' ? e.file : '';
    const label = typeof e.label === 'string' ? e.label.slice(0, 80) : '';
    const skip = (why) => mod._notChecked(result, `exactlyOnce ${rel || '(no file)'}${label ? ` "${label}"` : ''} not checked: ${why}`);
    const m = matcherOf(e);
    if (m.reason) return skip(m.reason);
    const file = readInside(projectRoot, rel, seen);
    if (file.reason) return skip(file.reason);
    const hits = file.lines.filter((l) => m.test(l.text)).map((l) => l.n);
    const id = `documentation:exactly-once:${rel}:${idx + 1}`;
    const what = label || `${m.mode} entry ${idx + 1}`;
    if (hits.length === 1) return result.addCheck(id, true, { file: rel, message: `${what}: appears once (line ${hits[0]})` });
    const message = hits.length === 0
      ? `${what}: the marker is missing (0 lines match)`
      : `${what}: ${hits.length} lines match, expected exactly 1: ${hits.join(', ')}`;
    return result.addCheck(id, false, {
      file: rel, line: hits[0] || 1, severity: 'error', message,
      suggestion: 'Keep one authoritative copy; delete the others (or restore the missing one)',
    });
  });
  if (entries.length > MAX_ENTRIES) mod._notChecked(result, `exactlyOnce: only the first ${MAX_ENTRIES} of ${entries.length} entries were checked`);
}

module.exports = { checkExactlyOnce };
