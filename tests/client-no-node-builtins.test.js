'use strict';
// A client bundle never reaches a Node built-in.
//
// Found 2026-11-24: /playground (a 'use client' page) failed in `next dev` with
// "Cannot find module 'node:fs': Unsupported external type Url for commonjs reference".
// Chain: playground/page.tsx -> free-suite -> gate-verdict -> repo-snapshot -> snapshot-spool
// (node:fs). bf270edbc fixed the same class and guarded only UNPREFIXED built-ins from
// repo-snapshot; 263fe07ba re-opened it with a node:-prefixed one that guard allows on purpose.
// This guard walks the import graph from EVERY 'use client' module and fails on any reachable
// Node built-in, prefixed or not.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { builtinModules } = require('node:module');
const { hasUseClientDirective } = require('../src/core/use-client-directive');

const ROOT = path.resolve(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const EXTS = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js'];
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, '').split('/')[0]));

function specifiersOf(src) {
  const out = [];
  const code = src.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, '');
  const re = /(?:^|[\s;])(?:import|export)\s+(type\s+)?(?:[^'"`;]*?\sfrom\s*)?['"]([^'"]+)['"]|\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  let m;
  while ((m = re.exec(code))) {
    if (m[1]) continue; // import type is erased
    out.push(m[2] || m[3]);
  }
  return out;
}

function isNodeBuiltin(spec) {
  if (spec.startsWith('node:')) return true;
  return !spec.startsWith('.') && !spec.startsWith('@/') && BUILTINS.has(spec.split('/')[0]);
}

function resolve(from, spec) {
  const base = spec.startsWith('@/') ? path.join(WEB, spec.slice(2)) : path.resolve(path.dirname(from), spec);
  for (const e of EXTS) {
    const f = base + e;
    if (fs.existsSync(f) && fs.statSync(f).isFile() && SOURCE.test(f)) return f;
  }
  return null;
}

// Returns [{ chain: [files...], builtin }] for every built-in reachable from a client root.
function violations(roots, read = (f) => fs.readFileSync(f, 'utf8')) {
  const found = [];
  for (const root of roots) {
    const seen = new Set();
    const walk = (file, chain) => {
      if (seen.has(file)) return;
      seen.add(file);
      let src;
      try { src = read(file); } catch { return; }
      for (const spec of specifiersOf(src)) {
        if (isNodeBuiltin(spec)) { found.push({ chain: [...chain, file], builtin: spec }); continue; }
        if (!spec.startsWith('.') && !spec.startsWith('@/')) continue;
        const next = resolve(file, spec);
        if (next) walk(next, [...chain, file]);
      }
    };
    walk(root, []);
  }
  return found;
}

function clientRoots(dir, acc = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === 'node_modules' || e.name === '.next') continue;
    const f = path.join(dir, e.name);
    if (e.isDirectory()) clientRoots(f, acc);
    else if (SOURCE.test(e.name) && hasUseClientDirective(fs.readFileSync(f, 'utf8'))) acc.push(f);
  }
  return acc;
}

const rel = (f) => path.relative(ROOT, f);

describe('client bundles reach no Node built-in', () => {
  it('no "use client" module reaches node:*, fs, path, child_process or crypto', () => {
    const roots = clientRoots(path.join(WEB, 'app'));
    assert.ok(roots.length > 20, `found only ${roots.length} client roots; the walker is blind`);
    const bad = violations(roots).map((v) => `${v.builtin}: ${v.chain.map(rel).join(' -> ')}`);
    assert.deepEqual(bad, []);
  });

  it('control: a client fixture that reaches node:fs fires, a server file stays quiet', () => {
    const files = {
      '/f/client.tsx': "'use client';\nimport { a } from './mid';\nexport default a;",
      '/f/mid.js': "const { s } = require('./spool');\nmodule.exports = { a: s };",
      '/f/spool.js': "const fs = require('node:fs');\nmodule.exports = { s: fs };",
      '/f/server.js': "const fs = require('node:fs');\nmodule.exports = fs;",
      '/f/pure.tsx': "'use client';\nimport type { X } from 'fs';\nexport default 1;",
    };
    const read = (f) => { if (!(f in files)) throw new Error('missing'); return files[f]; };
    const noFs = { existsSync: () => false };
    assert.ok(noFs);
    // resolve() reads the real disk, so wire the fixture graph through a path-keyed lookup.
    const origExists = fs.existsSync;
    const origStat = fs.statSync;
    fs.existsSync = (f) => f in files || origExists(f);
    fs.statSync = (f) => (f in files ? { isFile: () => true } : origStat(f));
    try {
      const hit = violations(['/f/client.tsx'], read);
      assert.equal(hit.length, 1);
      assert.equal(hit[0].builtin, 'node:fs');
      assert.deepEqual(hit[0].chain, ['/f/client.tsx', '/f/mid.js', '/f/spool.js']);
      assert.deepEqual(violations([], read), []);
      assert.deepEqual(violations(['/f/pure.tsx'], read), [], 'a type-only import is erased');
    } finally {
      fs.existsSync = origExists;
      fs.statSync = origStat;
    }
    // server.js is not a client root, so nothing walks it.
    assert.equal(hasUseClientDirective(files['/f/server.js']), false);
  });
});
