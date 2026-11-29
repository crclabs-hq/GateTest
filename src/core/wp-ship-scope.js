'use strict';

/**
 * What a WordPress.org release actually ships and what a PHP file does when it is loaded
 * (`wp-ship-scope.js`). The `wp-cert:missing-abspath-guard` hygiene check exists to stop
 * a direct request to a shipped file from running plugin code. Two facts decide whether
 * that can happen, and both are read from the files themselves:
 *
 *   1. `isNotShipped(path)`: the path is under the plugin's own top-level `tests/` directory, or its own
 *      `.distignore` / `.gitattributes` (`export-ignore`) removes it from the release.
 *   2. `isSideEffectFreeAtLoad(source)`: the file only declares (class, interface, trait,
 *      enum, function, const, namespace, use, declare) or returns a literal array
 *      (`index.asset.php`). Requesting it directly runs nothing and prints nothing.
 *
 * Anything else (a call, an assignment, an `echo`, markup outside `<?php ?>`) is a side
 * effect, so the guard stays required.
 */

const { tokenizePhp } = require('./ast-php-lexer');
const { findMatchingDelim } = require('./ast-php-sources');
const fs = require('node:fs');
const nodePath = require('node:path');

// Only the plugin's own top-level test directory. `includes/fixtures/` or `includes/Test/` ship unless the
// plugin's ignore files say otherwise, so they are not matched here.
const ROOT_TEST_DIRS = new Set(['tests', 'test', '__tests__']);
const DECLARATION_KEYWORDS = new Set(['class', 'interface', 'trait', 'enum']);
const LOAD_PROBES = new Set(['defined', 'function_exists', 'class_exists', 'interface_exists', 'trait_exists']);
const EXIT_WORDS = new Set(['exit', 'die', 'wp_die', 'return']);
const CLASS_MODIFIERS = new Set(['abstract', 'final', 'readonly']);
const ARRAY_PUNCT = new Set(['(', ')', '[', ']', ',', '-', '.', '\\']);

const lower = (t) => (t && t.type === 'ident' ? t.value.toLowerCase() : '');
const isCall = (toks, i) => toks[i] && toks[i].type === 'ident' && toks[i + 1] && toks[i + 1].value === '(';

function statementEnd(toks, from) {
  let d = 0;
  for (let i = from; i < toks.length; i += 1) {
    const v = toks[i].value;
    if (toks[i].type === 'string') continue;
    if (v === '(' || v === '[' || v === '{') d += 1;
    else if (v === ')' || v === ']' || v === '}') d -= 1;
    else if (v === ';' && d === 0) return i;
  }
  return toks.length;
}

function isLiteralArrayReturn(toks, from, end) {
  const first = toks[from];
  if (!first || !(first.value === '[' || lower(first) === 'array')) return false;
  for (let i = from; i < end; i += 1) {
    const t = toks[i];
    if (t.type === 'string') { if (t.interpolatedVars && t.interpolatedVars.length) return false; continue; }
    if (t.type === 'number' || t.value === '=>' || t.value === '::') continue;
    if (t.type === 'punct' && ARRAY_PUNCT.has(t.value)) continue;
    // A constant read (`true`, `PHP_VERSION`, `Foo::class`) has no effect; a call or `new` does.
    if (t.type === 'ident' && lower(t) !== 'new' && !isCall(toks, i)) continue;
    if (lower(t) === 'array' && toks[i + 1] && toks[i + 1].value === '(') continue;
    return false;
  }
  return true;
}

// `! probe(` with an optional namespace separator: the index of the probe name, else -1.
function negatedProbeAt(toks, k) {
  if (!toks[k] || toks[k].value !== '!') return -1;
  const at = toks[k + 1] && toks[k + 1].value === '\\' ? k + 2 : k + 1;
  return LOAD_PROBES.has(lower(toks[at])) && toks[at + 1] && toks[at + 1].value === '(' ? at : -1;
}
const isNegatedProbe = (toks, k) => negatedProbeAt(toks, k) >= 0;

function declarationEnd(toks, i) {
  // Skip `extends` / `implements` / return types to the opening brace, then past its match.
  let j = i;
  while (j < toks.length && toks[j].value !== '{' && toks[j].value !== ';') j += 1;
  if (!toks[j] || toks[j].value === ';') return j;
  return findMatchingDelim(toks, j, '{', '}');
}

function onlyDeclarations(toks, source) {
  let i = 0;
  while (i < toks.length) {
    const t = toks[i];
    const w = lower(t);
    if (t.type === 'close_tag') {
      if (htmlAfter(source, t.end)) return false;
      i += 1; continue;
    }
    if (t.value === ';' || t.value === '\\') { i += 1; continue; }
    // `#[Attribute]` precedes a declaration; `class_alias()` and `if ( ! class_exists( 'X' ) ) { declarations }` only declare.
    if (t.value === '#' && toks[i + 1] && toks[i + 1].value === '[') { i = findMatchingDelim(toks, i + 1, '[', ']') + 1; continue; }
    if (w === 'class_alias' && toks[i + 1] && toks[i + 1].value === '(') { i = statementEnd(toks, i) + 1; continue; }
    if (w === 'if' && isNegatedProbe(toks, i + 2)) {
      const close = findMatchingDelim(toks, i + 1, '(', ')');
      if (!toks[close + 1] || toks[close + 1].value !== '{') return false;
      const bodyEnd = findMatchingDelim(toks, close + 1, '{', '}');
      if (lower(toks[bodyEnd + 1]) === 'else' || lower(toks[bodyEnd + 1]) === 'elseif' || !onlyDeclarations(toks.slice(close + 2, bodyEnd), source)) return false;
      i = bodyEnd + 1; continue;
    }
    if (CLASS_MODIFIERS.has(w)) { i += 1; continue; }
    if (DECLARATION_KEYWORDS.has(w)) { i = declarationEnd(toks, i) + 1; continue; }
    if (w === 'function' && toks[i + 1] && (toks[i + 1].type === 'ident' || toks[i + 1].value === '&')) { i = declarationEnd(toks, i) + 1; continue; }
    if (w === 'use' || w === 'declare') { i = statementEnd(toks, i) + 1; continue; }
    if (w === 'namespace') {
      let j = i + 1;
      while (toks[j] && (toks[j].type === 'ident' || toks[j].value === '\\')) j += 1;
      if (toks[j] && toks[j].value === '{') {
        const close = findMatchingDelim(toks, j, '{', '}');
        if (!onlyDeclarations(toks.slice(j + 1, close), source)) return false;
        i = close + 1;
      } else i = j + 1;
      continue;
    }
    if (w === 'const') {
      const end = statementEnd(toks, i);
      if (toks.slice(i, end).some((_, k) => isCall(toks, i + k) || lower(toks[i + k]) === 'new')) return false;
      i = end + 1; continue;
    }
    if (w === 'return') return isLiteralArrayReturn(toks, i + 1, statementEnd(toks, i));
    return false;
  }
  return true;
}

// Markup outside `<?php ... ?>` is output at load. The lexer drops it, so read the raw text:
// before the first open tag, and after a top-level close tag (`end` is its offset in the source).
function htmlAfter(source, from) {
  const open = source.indexOf('<?', from);
  return source.slice(from, open < 0 ? source.length : open).trim() !== '';
}

/**
 * True when a top-level statement stops the file unless the host has loaded it:
 * `if ( ! defined( 'X' ) ) { exit; }` (or `function_exists`, `class_exists`, ...), or
 * `defined( 'X' ) || exit;`. `X` is a symbol only the host defines, so a direct request ends here.
 */
function hasHostLoadGuard(toks) {
  let depth = 0;
  for (let i = 0; i < toks.length; i += 1) {
    const t = toks[i];
    if (t.type !== 'string') {
      if (t.value === '{') depth += 1;
      else if (t.value === '}') depth -= 1;
    }
    if (depth !== 0) continue;
    if (lower(t) === 'if' && toks[i + 1] && toks[i + 1].value === '(') {
      const close = findMatchingDelim(toks, i + 1, '(', ')');
      if (isNegatedProbe(toks, i + 2)) {
        const end = toks[close + 1] && toks[close + 1].value === '{' ? findMatchingDelim(toks, close + 1, '{', '}') : statementEnd(toks, close + 1);
        if (toks.slice(close + 1, end + 1).some((x) => EXIT_WORDS.has(lower(x)))) return true;
      }
    } else if (LOAD_PROBES.has(lower(t)) && toks[i + 1] && toks[i + 1].value === '(') {
      const after = toks[findMatchingDelim(toks, i + 1, '(', ')') + 1];
      const next = after && toks[toks.indexOf(after) + 1];
      if (after && (after.value === '||' || lower(after) === 'or') && next && EXIT_WORDS.has(lower(next))) return true;
    }
  }
  return false;
}

/** True when loading the file runs no code and prints nothing, so a direct request is harmless. */
function isSideEffectFreeAtLoad(source) {
  if (typeof source !== 'string') return false;
  const toks = tokenizePhp(source);
  const leading = source.slice(0, Math.max(source.indexOf('<?'), 0)).trim();
  return toks.length > 0 && (leading === '' || leading.startsWith('#!')) && onlyDeclarations(toks, source);
}

function globToSegmentTest(seg) {
  if (seg === '**') return null;
  let re = '^';
  for (const ch of seg) re += ch === '*' ? '[^/]*' : ch === '?' ? '[^/]' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`${re}$`);
  return (s) => rx.test(s);
}

function segmentsMatch(tests, parts) {
  if (tests.length === 0) return parts.length === 0;
  if (tests[0] === null) return segmentsMatch(tests.slice(1), parts) || (parts.length > 0 && segmentsMatch(tests, parts.slice(1)));
  return parts.length > 0 && tests[0](parts[0]) && segmentsMatch(tests.slice(1), parts.slice(1));
}

function compileIgnorePattern(raw) {
  let p = raw.trim();
  if (!p || p.startsWith('#')) return null;
  const negate = p.startsWith('!');
  if (negate) p = p.slice(1);
  const dirOnly = p.endsWith('/');
  p = p.replace(/^\/+|\/+$/g, '');
  if (!p) return null;
  const anchored = raw.trim().replace(/^!/, '').startsWith('/') || p.includes('/');
  return { negate, dirOnly, anchored, tests: p.split('/').map(globToSegmentTest) };
}

function patternHits(rule, relPath) {
  const parts = relPath.split('/');
  if (rule.anchored) {
    for (let n = 1; n <= parts.length; n += 1) {
      if (segmentsMatch(rule.tests, parts.slice(0, n)) && (n < parts.length || !rule.dirOnly)) return true;
    }
    return false;
  }
  return parts.some((seg, k) => (k < parts.length - 1 || !rule.dirOnly) && rule.tests.length === 1 && rule.tests[0] && rule.tests[0](seg));
}

function lastMatchWins(rules, relPath) {
  let excluded = false;
  for (const r of rules) if (patternHits(r, relPath)) excluded = !r.negate;
  return excluded;
}

/**
 * Predicate over plugin-relative paths: not part of the release. Inputs are the raw text of the
 * plugin root's `.distignore` and `.gitattributes` (either may be missing).
 */
function createShipScope({ distignore = '', gitattributes = '' } = {}) {
  const distRules = String(distignore).split(/\r?\n/).map(compileIgnorePattern).filter(Boolean);
  const attrRules = [];
  for (const line of String(gitattributes).split(/\r?\n/)) {
    const m = line.trim().split(/\s+/);
    if (m.length < 2 || m[0].startsWith('#')) continue;
    const flags = m.slice(1);
    const on = flags.includes('export-ignore');
    const off = flags.includes('-export-ignore') || flags.includes('!export-ignore');
    const rule = on || off ? compileIgnorePattern(m[0]) : null;
    if (rule) attrRules.push({ ...rule, negate: off });
  }
  return {
    isNotShipped(relPath) {
      const rel = String(relPath).replace(/\\/g, '/');
      const parts = rel.split('/');
      const inRootTests = parts.length > 1 && ROOT_TEST_DIRS.has(parts[0].toLowerCase());
      return inRootTests || lastMatchWins(distRules, rel) || lastMatchWins(attrRules, rel);
    },
  };
}

function readIgnoreFile(dir, name) {
  try {
    const full = nodePath.join(dir, name);
    const st = fs.lstatSync(full);
    return st.isFile() && st.size <= 256 * 1024 ? fs.readFileSync(full, 'utf8') : '';
  } catch { return ''; /* error-ok: a plugin without the file ships everything it lists */ }
}

/** The ship scope of the plugin rooted at `dir`, from its own `.distignore` and `.gitattributes`. */
function createShipScopeForDir(dir) {
  return createShipScope({ distignore: readIgnoreFile(dir, '.distignore'), gitattributes: readIgnoreFile(dir, '.gitattributes') });
}

module.exports = { isSideEffectFreeAtLoad, hasHostLoadGuard, createShipScope, createShipScopeForDir };
