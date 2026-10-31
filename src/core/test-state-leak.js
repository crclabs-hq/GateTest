'use strict';
/**
 * testStateLeak: mutable module-scope state that several test files share.
 *
 * A non-test module keeps a top-level `Map` / `Set` / array / object that
 * code in the same module mutates; two or more test files import that module;
 * none of them resets the state and the module offers no reset function they
 * call. Whatever the first test leaves in the collection, the next one reads.
 * Real case (gluecron.com/ccantynz/tallrig, 2026-10): an order-dependent
 * leak of exactly this shape blocked every deploy for two days, and the
 * scan found nothing (issue ccantynz/gatetest#17804).
 *
 * Pure function over text plus the repo's ONE import graph
 * (src/core/import-graph.js, Doctrine 4); the flaky-tests module calls it.
 * Medium false-positive risk by design, so the finding ships at WARNING.
 */

const fs = require('fs');
const { stripStringsAndComments } = require('./source-strip');

// `const NAME = new Map(` / `new Set(` / `[]` / `{}` at column 0.
const DECL_RE = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(new\s+(?:Map|Set)\b|\[\s*\]|\{\s*\}|Object\.create\(\s*null\s*\))/;
const RESET_NAME_RE = /(?:reset|clear|flush|teardown|cleanup|dispose|wipe)/i;
const RESET_MODULES_RE = /\b(?:jest|vi)\.resetModules\s*\(|delete\s+require\.cache/;

function escapeRe(s) { return s.replace(/[$]/g, '\\$&'); }

/** Top-level mutable-collection declarations: [{name, line}] (1-based). */
function declaredState(masked) {
  const out = [];
  masked.split(/\r?\n/).forEach((line, i) => {
    const m = DECL_RE.exec(line);
    if (m) out.push({ name: m[1], line: i + 1 });
  });
  return out;
}

/**
 * Does code in this module mutate `name` while the program RUNS? A fill at
 * load time (a top-level `for` building a lookup table) is a constant, not
 * state: the mutation counts only when the top-level statement it sits in
 * holds a function (`function`, `=>`, a method) ahead of the mutating line.
 */
function isMutated(masked, name) {
  const n = escapeRe(name);
  const mut = new RegExp(
    `(?<![\\w$.])${n}\\s*\\.\\s*(?:set|add|push|unshift|splice|pop|shift|delete|clear)\\s*\\(`
    + `|(?<![\\w$.])${n}\\s*(?:\\[[^\\]]*\\]|\\.[A-Za-z_$][\\w$]*)\\s*(?:=(?!=)|\\+=|\\|\\|=|\\?\\?=)`
    + `|Object\\.assign\\(\\s*${n}\\b`,
  );
  const lines = masked.split(/\r?\n/);
  let chunk = [];
  for (let i = 0; i <= lines.length; i += 1) {
    const l = i < lines.length ? lines[i] : '';
    const startsChunk = i === lines.length || (/^\S/.test(l) && !/^[})\]]/.test(l));
    if (startsChunk) chunk = [];
    chunk.push(l);
    if (i === lines.length) break;
    if (mut.test(l) && inFunction(chunk)) return true;
  }
  return false;
}

/** Does the top-level statement so far (lines up to the mutation) hold a function? */
function inFunction(chunk) {
  const head = chunk.join('\n');
  return /\bfunction\b|=>|^\s+(?:async\s+)?[A-Za-z_$][\w$]*\s*\([^)]*\)\s*\{/m.test(head)
    || /^(?:export\s+)?(?:default\s+)?class\b/.test(chunk[0]);
}

/** Names the module defines that read like a reset hook. */
function resetNames(masked) {
  const names = new Set();
  const re = /(?:function\s+|(?:const|let|var)\s+|exports\.|^\s*)([A-Za-z_$][\w$]*)/gm;
  for (const m of masked.matchAll(re)) if (RESET_NAME_RE.test(m[1])) names.add(m[1]);
  return names;
}

/** Does this test file reset `state` of the module (any of the three ways)? */
function testResets(testMasked, state, fns) {
  if (RESET_MODULES_RE.test(testMasked)) return true;
  const n = escapeRe(state);
  if (new RegExp(`(?<![\\w$])${n}\\s*\\.clear\\s*\\(|(?<![\\w$])${n}\\.length\\s*=\\s*0|(?<![\\w$])${n}\\s*=(?!=)`).test(testMasked)) return true;
  for (const f of fns) if (new RegExp(`(?<![\\w$])${escapeRe(f)}\\s*\\(`).test(testMasked)) return true;
  return false;
}

/**
 * @param {object} opts
 * @param {object} opts.graph       buildImportGraph() result
 * @param {Set<string>} opts.testFiles  absolute paths of test files
 * @param {(abs:string)=>boolean} opts.isTestPath  true for any test-area file
 * @returns {{findings: Array, modulesChecked: number}}
 */
function findTestStateLeaks({ graph, testFiles, isTestPath }) {
  const importers = new Map(); // source module -> Set(test file)
  for (const t of testFiles) {
    for (const dep of graph.fullGraph.get(t) || []) {
      if (isTestPath(dep) || testFiles.has(dep)) continue;
      if (!importers.has(dep)) importers.set(dep, new Set());
      importers.get(dep).add(t);
    }
  }
  const maskedCache = new Map();
  const maskedOf = (abs) => {
    if (!maskedCache.has(abs)) {
      let text = '';
      try { text = fs.readFileSync(abs, 'utf-8'); } catch { /* error-ok: unreadable file is simply not examined */ }
      maskedCache.set(abs, stripStringsAndComments(text));
    }
    return maskedCache.get(abs);
  };
  const findings = [];
  let modulesChecked = 0;
  for (const [mod, tests] of importers) {
    if (tests.size < 2) continue;
    modulesChecked += 1;
    const masked = maskedOf(mod);
    const fns = resetNames(masked);
    for (const st of declaredState(masked)) {
      if (!isMutated(masked, st.name)) continue;
      if ([...tests].some((t) => testResets(maskedOf(t), st.name, fns))) continue;
      findings.push({ module: mod, name: st.name, line: st.line, tests: [...tests].sort(), resetFns: [...fns] });
    }
  }
  return { findings, modulesChecked };
}

module.exports = { findTestStateLeaks, declaredState, isMutated, resetNames, testResets };
