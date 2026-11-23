#!/usr/bin/env node
'use strict';
/**
 * Lists every parent path a visitor can reach by trimming a URL that has no
 * page, route or redirect of its own (the parent-path 404). Walks
 * website/app (or the dir given), skips route groups (x), dynamic segments
 * private _x and @x folders, intercepting routes (.)x (..)x (...)x (not URL
 * segments) and api/**. Route groups (x) are transparent. Dynamic segments
 * ([x], [...x]) are kept as segments and count as children, so a parent whose
 * only child is dynamic (/score -> /score/[owner]/[repo]) is a gap, and so is
 * a dynamic directory with no page of its own (/score/[owner]): a visitor
 * trimming the URL hits the same dead end. An optional catch-all [[...x]]
 * serves its parent, so it adds no segment. A gap is an ancestor segment path that
 * has at least one descendant PAGE (page.tsx/jsx/js/ts) and no page.* or
 * route.* of its own, and no source in next.config redirects.
 * Usage: node scripts/ops/list-parent-path-gaps.js [appDir] [--json]
 */
const fs = require('fs');
const path = require('path');

const PAGE = /^page\.(tsx|jsx|ts|js)$/;
const ROUTE = /^route\.(ts|js)$/;

function walk(dir, segs, out) {
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  const names = entries.filter((e) => e.isFile()).map((e) => e.name);
  const url = '/' + segs.join('/');
  if (names.some((n) => PAGE.test(n))) out.pages.add(url);
  if (names.some((n) => ROUTE.test(n))) out.routes.add(url);
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const n = e.name;
    if (n.startsWith('_') || n.startsWith('@') || /^\(\.{1,3}\)/.test(n)) continue;
    if (segs.length === 0 && n === 'api') continue;
    const group = /^\(.*\)$/.test(n);
    const transparent = group || /^\[\[\.\.\..*\]\]$/.test(n);
    walk(path.join(dir, n), transparent ? segs : segs.concat(n), out);
  }
}

function configRedirectSources(appDir) {
  const cfg = path.join(appDir, '..', 'next.config.ts');
  let text = '';
  try { text = fs.readFileSync(cfg, 'utf8'); } catch { return new Set(); }
  const set = new Set();
  for (const m of text.matchAll(/source:\s*["'`](\/[^"'`*]*)["'`]/g)) {
    // A :param segment is the same URL space as a [param] directory.
    set.add(m[1].replace(/\/$/, '').replace(/\/:([A-Za-z0-9_]+)/g, '/[$1]') || '/');
  }
  return set;
}

function findGaps(appDir) {
  const out = { pages: new Set(), routes: new Set() };
  walk(appDir, [], out);
  const redirects = configRedirectSources(appDir);
  const have = new Set([...out.pages, ...out.routes, ...redirects]);
  const gaps = new Map();
  for (const page of out.pages) {
    const segs = page.split('/').filter(Boolean);
    for (let i = 1; i < segs.length; i++) {
      const anc = '/' + segs.slice(0, i).join('/');
      if (have.has(anc)) continue;
      if (!gaps.has(anc)) gaps.set(anc, []);
      gaps.get(anc).push(page);
    }
  }
  return [...gaps.entries()].sort().map(([p, children]) => ({ path: p, children: children.sort() }));
}

module.exports = { findGaps };

if (require.main === module) {
  const args = process.argv.slice(2);
  const appDir = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(__dirname, '..', '..', 'website', 'app'));
  const gaps = findGaps(appDir);
  if (args.includes('--json')) console.log(JSON.stringify(gaps, null, 2));
  else if (!gaps.length) console.log('no parent-path gaps');
  else for (const g of gaps) console.log(`${g.path}  (${g.children.length} child page(s): ${g.children.slice(0, 4).join(', ')})`);
}
