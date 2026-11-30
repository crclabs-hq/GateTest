/**
 * ESLint `--cache` without `--cache-strategy content` — the one definition.
 *
 * ESLint's default cache strategy is `metadata` (file size + mtime). An edit
 * that keeps the size and lands inside the mtime resolution reuses a stale
 * pass: the lint says clean on code it never read. `--cache-strategy content`
 * keys the cache on a hash of the file, so a same-size edit is re-linted.
 *
 * Pure functions, linear in the input, no I/O. The module that reports
 * (`ciParamValidator`) owns the file walk.
 */

'use strict';

const MAX_TEXT = 1024 * 1024;     // bytes read per file
const MAX_ARRAY = 2000;           // chars of one array literal considered

const CACHE_FLAG_RE = /(?:^|\s)--cache(?=\s|=|$)/;
const STRATEGY_CONTENT_RE = /--cache-strategy(?:\s+|=)['"]?content\b/;
const ESLINT_RE = /\beslint\b/;

/** Does one shell command line run eslint with `--cache` and no content strategy? */
function commandHasStaleCache(command) {
  const text = String(command || '');
  if (!ESLINT_RE.test(text) || !CACHE_FLAG_RE.test(text)) return false;
  return !STRATEGY_CONTENT_RE.test(text);
}

// Split a script / run block into commands: shell separators, with a
// backslash-newline continuation joined first.
function commandsOf(text) {
  return String(text)
    .replace(/\\\r?\n/g, ' ')
    .split(/\r?\n|&&|\|\||;|\|/);
}

/** package.json `scripts` (an object, or the raw JSON text): names of scripts that fire. */
function scriptsWithStaleCache(pkgText) {
  let pkg;
  try { pkg = JSON.parse(String(pkgText).slice(0, MAX_TEXT)); } catch { return []; /* error-ok — unparseable package.json is another module's finding */ }
  const scripts = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {};
  return Object.entries(scripts)
    .filter(([, v]) => typeof v === 'string' && commandsOf(v).some(commandHasStaleCache))
    .map(([name]) => name);
}

/** Workflow YAML: 1-based line numbers of the command lines that fire. */
function workflowLinesWithStaleCache(yamlText) {
  const text = String(yamlText).slice(0, MAX_TEXT);
  const lines = text.split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < lines.length; i += 1) {
    let joined = lines[i];
    const start = i;
    while (/\\\s*$/.test(joined) && i + 1 < lines.length) { i += 1; joined = `${joined.replace(/\\\s*$/, ' ')}${lines[i]}`; }
    if (/^\s*#/.test(joined)) continue;
    if (commandsOf(joined).some(commandHasStaleCache)) hits.push(start + 1);
  }
  return hits;
}

/**
 * JS/TS source: 1-based lines of argv array literals (`execFile(bin, [...])`,
 * `spawn`, a `const args = [...]`) that carry a `'--cache'` element and no
 * `'--cache-strategy', 'content'` pair, in a file that names eslint.
 */
function arrayLinesWithStaleCache(source) {
  const text = String(source).slice(0, MAX_TEXT);
  if (!/eslint/i.test(text) || !text.includes('--cache')) return [];
  const hits = [];
  const arrayRe = /\[([^[\]]{0,2000})\]/g;
  let m;
  while ((m = arrayRe.exec(text))) {
    const body = m[1];
    if (body.length > MAX_ARRAY || !/['"`]--cache['"`]/.test(body)) continue;
    if (/['"`]--cache-strategy(?:=|['"`]\s*,\s*['"`])content['"`]/.test(body)) continue;
    hits.push(text.slice(0, m.index + m[0].indexOf('--cache')).split('\n').length);
  }
  return hits;
}

module.exports = { commandHasStaleCache, scriptsWithStaleCache, workflowLinesWithStaleCache, arrayLinesWithStaleCache };
