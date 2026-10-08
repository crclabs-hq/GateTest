'use strict';

// =============================================================================
// ROUTE EXPORTS — a Next route module exports route fields and nothing else
// =============================================================================
// A route.ts may export only HTTP handlers and route segment config. Anything
// else (the 2026-10-07 case: website/app/api/status/route.ts exporting the
// REQUIRED / IMPORTANT env catalogue for the admin Overview) compiles, then
// fails `next build --webpack` at "Running TypeScript" with TS2344
// "Property 'REQUIRED' is incompatible with index signature". The default
// Turbopack `next build` (what the box deploy runs) does NOT catch it —
// measured 2026-10-08 on c0bd34e6 with the exports put back: exit 0, 301/301
// pages. So only a webpack build saw it. This test catches it in seconds:
// shared values belong in app/lib (the catalogue lives in
// app/lib/env-catalogue.js, Doctrine #4).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const APP = path.resolve(__dirname, '..', 'website', 'app');

const ALLOWED = new Set([
  // HTTP handlers
  'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE',
  // Route segment config + static params
  'dynamic', 'dynamicParams', 'revalidate', 'fetchCache', 'runtime',
  'preferredRegion', 'maxDuration', 'generateStaticParams',
]);

function routeFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) routeFiles(full, out);
    else if (/^route\.(ts|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Names a module exports at runtime. Type-only exports are erased by the
// compiler, so they are not counted.
function exportedNames(src) {
  const names = [];
  const decl = /^export\s+(?:async\s+)?(?:const|let|var|function\*?|class)\s+([A-Za-z_$][\w$]*)/gm;
  for (const m of src.matchAll(decl)) names.push(m[1]);
  if (/^export\s+default\b/m.test(src)) names.push('default');
  for (const m of src.matchAll(/^export\s*\{([^}]*)\}/gm)) {
    for (const part of m[1].split(',')) {
      const spec = part.trim();
      if (!spec || spec.startsWith('type ')) continue;
      names.push(spec.split(/\s+as\s+/).pop().trim());
    }
  }
  return names;
}

describe('route modules export route fields only', () => {
  it('the export reader sees declarations, re-exports and defaults', () => {
    const sample = [
      'export const dynamic = "force-dynamic";',
      'export async function GET() {}',
      'export const REQUIRED = [];',
      'export { a as IMPORTANT, type T };',
      'export type Row = { name: string };',
      'export default function x() {}',
    ].join('\n');
    assert.deepEqual(exportedNames(sample), ['dynamic', 'GET', 'REQUIRED', 'default', 'IMPORTANT']);
  });

  it('finds the route files', () => {
    assert.ok(routeFiles(APP).length > 50, 'expected the app router route files under website/app');
  });

  it('no route.ts / route.js exports anything else', () => {
    const offenders = [];
    for (const file of routeFiles(APP)) {
      const extra = exportedNames(fs.readFileSync(file, 'utf8')).filter((n) => !ALLOWED.has(n));
      if (extra.length) offenders.push(`${path.relative(APP, file).split(path.sep).join('/')}: ${extra.join(', ')}`);
    }
    assert.deepEqual(offenders, [], 'move these exports into app/lib and import them from there');
  });
});
