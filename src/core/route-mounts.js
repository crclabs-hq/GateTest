'use strict';
/**
 * One definition of "where is this router mounted" (Doctrine #4). A router file
 * declares `router.get('/')`; the URL a client sees is the mount prefix plus
 * that path, and the prefix lives in ANOTHER file:
 *   Hono     `app.route('/v1/x', router)`, `app.basePath('/v1')`
 *   Express  `app.use('/v1/x', router)` (router imported, or `require()` inline)
 *   Fastify  `app.register(plugin, { prefix: '/v1/x' })`
 * Imports are followed with the import graph's `resolveImport` (relative
 * specifiers only; an alias we cannot resolve leaves the router unmounted,
 * which keeps the pre-existing behaviour). Nested mounts compose.
 *
 * `analyseMounts(files, readFile)` -> `{ forFile(absPath) }` where `forFile`
 * returns `{ mounted, prefixes, unresolved }`:
 *   mounted:false  nothing mounts this file: callers keep the raw path
 *   unresolved     some mount of this file (or a parent) has a dynamic prefix:
 *                  the URL is NOT KNOWN, so no verdict may be given
 */

const path = require('path');
const { resolveImport } = require('./import-graph');

const IDENT = '[A-Za-z_$][\\w$]*';
const LITERAL = /^\s*(['"`])([^'"`$]*)\1\s*$/;
const MOUNT_RE = new RegExp(`\\.\\s*(?:route|use)\\s*\\(\\s*([^,()]+?)\\s*,\\s*(?:(${IDENT})\\s*[,)]|require\\(\\s*['"](\\.[^'"]+)['"]\\s*\\))`, 'g');
const REGISTER_RE = new RegExp(`\\.\\s*register\\s*\\(\\s*(?:(${IDENT})|require\\(\\s*['"](\\.[^'"]+)['"]\\s*\\))\\s*(?:,\\s*\\{([^}]*)\\})?`, 'g');
const BASEPATH_RE = /\.\s*basePath\s*\(\s*([^()]*?)\s*\)/g;

function literalOf(expr) {
  const m = LITERAL.exec(expr);
  return m ? m[2] : null;
}

function clean(prefix) {
  const p = prefix.replace(/\/+$/, '');
  return p && !p.startsWith('/') ? `/${p}` : p;
}

function joinUrl(prefix, route) {
  const joined = clean(prefix) + (route === '/' ? '' : route);
  return joined || '/';
}

function localNames(clause) {
  return clause.replace(/[{}*]/g, ' ').split(',')
    .map((s) => s.trim().split(/\s+as\s+|\s*:\s*/).pop().trim())
    .filter((n) => new RegExp(`^${IDENT}$`).test(n));
}

/** local name -> absolute target file, for every relative import we can resolve. */
function importMap(text, dir, fileSet) {
  const map = new Map();
  const add = (clause, spec) => {
    const target = resolveImport(dir, spec, fileSet);
    if (target) for (const n of localNames(clause)) map.set(n, target);
  };
  for (const m of text.matchAll(/\bimport\s+([^'"]+?)\s+from\s+['"](\.[^'"]+)['"]/g)) add(m[1], m[2]);
  for (const m of text.matchAll(/\b(?:const|let|var)\s+([^=;]+?)\s*=\s*require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) add(m[1], m[2]);
  return map;
}

function mountsIn(file, text, fileSet) {
  const dir = path.dirname(file);
  const imports = importMap(text, dir, fileSet);
  const edges = []; // { target, prefix } (prefix null = dynamic)
  const target = (name, spec) => (spec ? resolveImport(dir, spec, fileSet) : imports.get(name));
  for (const m of text.matchAll(MOUNT_RE)) {
    const t = target(m[2], m[3]);
    if (t && t !== file) edges.push({ target: t, prefix: literalOf(m[1]) });
  }
  for (const m of text.matchAll(REGISTER_RE)) {
    const t = target(m[1], m[2]);
    if (!t || t === file) continue;
    const opt = /\bprefix\s*:\s*([^,}]+)/.exec(m[3] || '');
    edges.push({ target: t, prefix: opt ? literalOf(opt[1]) : '' });
  }
  return edges;
}

function basePathOf(text) {
  let base = '';
  for (const m of text.matchAll(BASEPATH_RE)) {
    const lit = literalOf(m[1]);
    if (lit === null) return null;
    base += clean(lit);
  }
  return base;
}

function analyseMounts(files, readFile) {
  const fileSet = new Set(files);
  const incoming = new Map(); // target -> [{ from, prefix }]
  const base = new Map();
  for (const f of files) {
    const text = readFile(f);
    if (!text) continue;
    base.set(f, basePathOf(text));
    for (const e of mountsIn(f, text, fileSet)) {
      if (!incoming.has(e.target)) incoming.set(e.target, []);
      incoming.get(e.target).push({ from: f, prefix: e.prefix });
    }
  }
  // Prefixes a file's routes sit under from mounts alone (its own basePath is added by forFile).
  const memo = new Map();
  const resolve = (f, seen) => {
    if (memo.has(f)) return memo.get(f);
    const parents = incoming.get(f);
    if (!parents || seen.has(f)) return { mounted: false, prefixes: [''], unresolved: false };
    seen.add(f);
    const out = { mounted: true, prefixes: [], unresolved: false };
    for (const { from, prefix } of parents) {
      const up = resolve(from, seen);
      const own = base.get(from);
      if (prefix === null || own === null || up.unresolved) { out.unresolved = true; continue; }
      for (const q of up.prefixes) out.prefixes.push(clean(q) + clean(own || '') + clean(prefix));
    }
    seen.delete(f);
    memo.set(f, out);
    return out;
  };
  return {
    forFile(f) {
      const r = resolve(f, new Set());
      const own = base.get(f);
      if (own === null) return { mounted: true, prefixes: [], unresolved: true };
      return {
        mounted: r.mounted || own !== '',
        unresolved: r.unresolved,
        prefixes: [...new Set(r.prefixes)].map((p) => p + clean(own || '')),
      };
    },
  };
}

module.exports = { analyseMounts, joinUrl };
