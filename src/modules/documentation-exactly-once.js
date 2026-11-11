'use strict';
/**
 * documentation:exactly-once — a repo-configured "this marker appears exactly
 * once" rule for a single-source-of-truth document (issue 21430, item 6: a
 * status document held five "PRODUCTION GROUND TRUTH" banners naming two
 * different commits after merges kept both sides).
 *
 * `.gatetest.json`:
 *   "modules": { "documentation": { "exactlyOnce": [
 *     { "file": "docs/STATUS.md", "pattern": "^> \\*\\*PRODUCTION GROUND TRUTH", "label": "banner" }
 *   ] } }
 *
 * Per entry, the lines of the file matching the pattern are counted, lines
 * inside fenced code blocks ignored. 1 passes; more than 1 or 0 is an error
 * naming the lines. A missing file or an unusable pattern is NOT CHECKED, with
 * the reason. No configuration: nothing is done and nothing is said.
 * The pattern is repo-owned input, so it is bounded: at most 300 characters,
 * compiled in try/catch, no nested unbounded quantifier, and lines over 2,000
 * characters are not tested.
 */
const fs = require('fs');
const path = require('path');

const MAX_PATTERN = 300;
const MAX_LINE = 2000;
const MAX_BYTES = 5 * 1024 * 1024;
// A quantified group that itself holds an unbounded quantifier: (a+)+, (.*)*
const NESTED_QUANT = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

/** Compile a repo-supplied pattern or say why not. */
function compilePattern(pattern) {
  if (typeof pattern !== 'string' || pattern.length === 0) return { reason: 'the pattern is missing or empty' };
  if (pattern.length > MAX_PATTERN) return { reason: `the pattern is longer than ${MAX_PATTERN} characters` };
  if (NESTED_QUANT.test(pattern)) return { reason: 'the pattern nests an unbounded quantifier (backtracking risk)' };
  try {
    return { re: new RegExp(pattern) };
  } catch (err) {
    return { reason: `the pattern is not a valid regular expression (${err.message})` };
  }
}

/** 1-based line numbers matching `re`, outside ``` / ~~~ fences. */
function matchingLines(content, re) {
  const hits = [];
  let fence = null;
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    const f = /^ {0,3}(`{3,}|~{3,})/.exec(l);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length) fence = null;
      continue;
    }
    if (f) { fence = f[1]; continue; }
    if (l.length > MAX_LINE) continue;
    if (re.test(l)) hits.push(i + 1);
  }
  return hits;
}

function entriesOf(config) {
  let mc = {};
  try {
    if (config && typeof config.getModuleConfig === 'function') mc = config.getModuleConfig('documentation');
    else if (config && config.modules) mc = config.modules.documentation;
  } catch { mc = {}; }
  const list = mc && mc.exactlyOnce;
  return Array.isArray(list) ? list : [];
}

/**
 * @param {object} mod DocumentationModule (supplies `_notChecked`)
 */
function checkExactlyOnce(mod, projectRoot, result, config) {
  const seen = new Set();
  for (const entry of entriesOf(config)) {
    const e = entry && typeof entry === 'object' ? entry : {};
    const rel = typeof e.file === 'string' ? e.file : '';
    const name = e.label || e.pattern;
    const skip = (why) => mod._notChecked(result, `exactlyOnce ${rel || '(no file)'} "${name}" not checked: ${why}`);
    const { re, reason } = compilePattern(e.pattern);
    if (reason) { skip(reason); continue; }
    const abs = rel ? path.resolve(projectRoot, rel) : '';
    if (!rel || !abs.startsWith(path.resolve(projectRoot) + path.sep)) { skip('the file is missing or outside the repository'); continue; }
    let content;
    try {
      if (fs.statSync(abs).size > MAX_BYTES) { skip('the file is over 5 MB'); continue; }
      content = fs.readFileSync(abs, 'utf-8');
    } catch { skip('the file does not exist or cannot be read'); continue; }
    const hits = matchingLines(content, re);
    // two entries for one file are judged alone, each with its own id
    const id = `documentation:exactly-once:${rel}${seen.has(rel) ? `:${seen.size}` : ''}`;
    seen.add(rel);
    const what = e.label || e.pattern;
    if (hits.length === 1) { result.addCheck(id, true, { file: rel, message: `${what}: appears once (line ${hits[0]})` }); continue; }
    const message = hits.length === 0
      ? `${what}: the marker is missing (0 lines match /${e.pattern}/)`
      : `${what}: ${hits.length} lines match, expected exactly 1: ${hits.join(', ')}`;
    result.addCheck(id, false, {
      file: rel, line: hits[0] || 1, severity: 'error', message,
      suggestion: 'Keep one authoritative copy; delete the others (or restore the missing one)',
    });
  }
}

module.exports = { checkExactlyOnce };
