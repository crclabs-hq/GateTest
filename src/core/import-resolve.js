'use strict';
/**
 * One-hop resolution of a name imported from a RELATIVE file in the scanned
 * tree, so a guard can be judged by what the imported list or helper really
 * is (src/core/guard-coverage.js `resolve`). Bounded: one hop only (the target
 * is never itself resolved), files up to MAX_BYTES, a per-run cache keyed by
 * absolute path (create ONE `cache` Map per scan run), and nothing outside the
 * project root. Package imports, dynamic requires and default imports do not
 * resolve; the guard then does not count.
 */

const fs = require('fs');
const path = require('path');
const { maskSource } = require('./source-strip');

const MAX_BYTES = 200 * 1024;
const SUFFIXES = ['', '.js', '.mjs', '.cjs', '.ts', '.tsx', '/index.js', '/index.ts'];

/** `{ a, b: c }` (require) or `{ a, b as c }` (import) -> [[exported, local], ...]. */
function bindingPairs(list) {
  return list.split(',').map((part) => {
    const [exported, local] = part.trim().split(/\s*:\s*|\s+as\s+/);
    return exported ? [exported, local || exported] : null;
  }).filter((p) => p && /^[A-Za-z_$][\w$]*$/.test(p[0]) && /^[A-Za-z_$][\w$]*$/.test(p[1]));
}

/** local name -> {spec, exported} for every relative named import in the file. */
function importBindings(lines) {
  const text = lines.join('\n');
  const map = new Map();
  const add = (spec, pairs) => { for (const [exported, local] of pairs) map.set(local, { spec, exported }); };
  for (const m of text.matchAll(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) add(m[2], bindingPairs(m[1]));
  for (const m of text.matchAll(/\bimport\s*\{([^}]*)\}\s*from\s*['"](\.[^'"]+)['"]/g)) add(m[2], bindingPairs(m[1]));
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) {
    map.set(m[1], { spec: m[2], exported: m[3] });
  }
  return map;
}

/**
 * Read a candidate import target, or null. Containment is judged on the REAL
 * path: a symlink in the repository that points outside the project root is
 * not followed, and anything that is not a regular file (FIFO, directory,
 * device) or is larger than MAX_BYTES is not read.
 */
function loadTarget(abs, realRoot, cache) {
  if (cache.has(abs)) return cache.get(abs);
  let target = null;
  try {
    const real = fs.realpathSync(abs);
    if (real.startsWith(realRoot + path.sep)) {
      const st = fs.lstatSync(real);
      if (st.isFile() && st.size <= MAX_BYTES) {
        const content = fs.readFileSync(real, 'utf-8');
        target = { lines: content.split(/\r?\n/), masked: maskSource(content, path.relative(realRoot, real)).split(/\r?\n/) };
      }
    }
  } catch { /* unreadable or missing: not resolvable */ }
  cache.set(abs, target);
  return target;
}

/**
 * @param {object} a
 * @param {string} a.projectRoot
 * @param {string} a.file absolute path of the file being scanned
 * @param {string[]} a.lines its raw lines
 * @param {Map<string, object>} a.cache per-run cache (one Map for the whole scan)
 * @returns {(name: string) => ({lines: string[], masked: string[], name: string}|null)}
 */
function makeImportResolver({ projectRoot, file, lines, cache }) {
  const root = path.resolve(projectRoot);
  let realRoot = null;
  let bindings = null;
  return (name) => {
    bindings = bindings || importBindings(lines);
    const binding = bindings.get(name);
    if (!binding) return null;
    for (const suffix of SUFFIXES) {
      const abs = path.resolve(path.dirname(file), binding.spec + suffix);
      if (!abs.startsWith(root + path.sep)) return null;
      try { realRoot = realRoot || fs.realpathSync(root); } catch { return null; }
      const target = loadTarget(abs, realRoot, cache);
      if (target) return { lines: target.lines, masked: target.masked, name: binding.exported };
    }
    return null;
  };
}

module.exports = { makeImportResolver, importBindings };
