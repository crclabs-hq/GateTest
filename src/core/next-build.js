'use strict';

/**
 * The one home for reading a Next.js build's own size evidence (Doctrine 4):
 * both bundleSize and performance import it, so a Next app gets one answer.
 *
 *  - A `.next` with no `BUILD_ID` came from `next dev`: its chunks are
 *    unminified and carry hot-reload runtime, so no size verdict is possible
 *    (state 'dev', reported NOT CHECKED).
 *  - A production build is judged PER ROUTE: a route's first load is the union
 *    of its chunks (from app-build-manifest.json for the App Router,
 *    build-manifest.json for the Pages Router) plus the shared root chunks,
 *    deduplicated, measured gzipped (the unit Next reports).
 *  - The Pages Router fallbacks `/_app`, `/_error`, `/_document` are only
 *    judged when the project has a `pages/` or `src/pages` directory.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEV_REASON = 'development build found; run `next build`';
const PAGES_FALLBACKS = new Set(['/_app', '/_error', '/_document']);

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf-8')); } catch { return null; }
}

function hasPagesDir(projectRoot) {
  return ['pages', path.join('src', 'pages')].some((d) => {
    try { return fs.statSync(path.join(projectRoot, d)).isDirectory(); } catch { return false; }
  });
}

/** 'none' (no .next), 'dev' (no BUILD_ID), or 'prod'. */
function nextBuildState(projectRoot) {
  const nextDir = path.join(projectRoot, '.next');
  if (!fs.existsSync(nextDir)) return 'none';
  return fs.existsSync(path.join(nextDir, 'BUILD_ID')) ? 'prod' : 'dev';
}

function gzipSizer(nextDir) {
  const cache = new Map();
  return (file) => {
    if (cache.has(file)) return cache.get(file);
    let size = null; // null = unreadable: never counted as 0 bytes
    try { size = zlib.gzipSync(fs.readFileSync(path.join(nextDir, file))).length; } catch { size = null; }
    cache.set(file, size);
    return size;
  };
}

// Layout keys that wrap an app-router page key: "/a/b/page" -> "/layout", "/a/layout", "/a/b/layout".
function layoutKeys(pageKey) {
  const segs = pageKey.split('/').filter(Boolean);
  segs.pop(); // "page"
  const keys = ['/layout'];
  for (let i = 1; i <= segs.length; i++) keys.push(`/${segs.slice(0, i).join('/')}/layout`);
  return keys;
}

/**
 * Per-route first-load chunk lists of a production build.
 * Returns { routes: [{ route, router, files }], unreadable: [names] }.
 */
function routeFileSets(nextDir, projectRoot) {
  const unreadable = [];
  const routes = [];
  const build = fs.existsSync(path.join(nextDir, 'build-manifest.json')) ? readJson(path.join(nextDir, 'build-manifest.json')) : undefined;
  if (build === null) unreadable.push('.next/build-manifest.json');
  const shared = new Set((build && build.rootMainFiles) || []);

  const appFile = path.join(nextDir, 'app-build-manifest.json');
  const app = fs.existsSync(appFile) ? readJson(appFile) : undefined;
  if (app === null) unreadable.push('.next/app-build-manifest.json');
  if (app && app.pages) {
    for (const key of Object.keys(app.pages)) {
      if (key !== '/page' && !key.endsWith('/page')) continue;
      const set = new Set(shared);
      for (const k of [...layoutKeys(key), key]) for (const f of app.pages[k] || []) set.add(f);
      routes.push({ route: key.replace(/\/page$/, '') || '/', router: 'app', files: set });
    }
  }

  if (build && build.pages) {
    const pagesRouter = hasPagesDir(projectRoot);
    const appShell = new Set(build.pages['/_app'] || []);
    for (const [route, files] of Object.entries(build.pages)) {
      if (PAGES_FALLBACKS.has(route) && !pagesRouter) continue;
      routes.push({ route, router: 'pages', files: new Set([...appShell, ...files]) });
    }
  }
  return { routes, unreadable };
}

/**
 * Judge a production build. Returns
 *  { state, reason?, unreadable, routes: [{ route, router, js, css, files }], heaviestJs, heaviestCss, unit: 'gzip' }
 * `js` / `css` are gzipped bytes of the route's deduplicated first-load files.
 */
function nextFirstLoad(projectRoot) {
  const state = nextBuildState(projectRoot);
  if (state !== 'prod') return { state, reason: state === 'dev' ? DEV_REASON : undefined, routes: [], unreadable: [], unit: 'gzip' };
  const nextDir = path.join(projectRoot, '.next');
  const sizeOf = gzipSizer(nextDir);
  const { routes, unreadable } = routeFileSets(nextDir, projectRoot);
  const measured = [];
  const unmeasured = []; // routes with an unreadable chunk: NOT CHECKED, never a 0-byte pass
  for (const r of routes) {
    const files = [...r.files];
    const missing = files.filter((f) => (f.endsWith('.js') || f.endsWith('.css')) && sizeOf(f) === null);
    if (missing.length > 0) { unmeasured.push({ route: r.route, router: r.router, missing }); continue; }
    const sum = (ext) => files.filter((f) => f.endsWith(ext)).reduce((n, f) => n + sizeOf(f), 0);
    measured.push({ route: r.route, router: r.router, files, js: sum('.js'), css: sum('.css') });
  }
  const top = (key) => measured.reduce((a, b) => (a && a[key] >= b[key] ? a : b), null);
  return { state, routes: measured, unmeasured, unreadable, heaviestJs: top('js'), heaviestCss: top('css'), unit: 'gzip', sizeOf };
}

/** One sentence naming why a prod build could not be (fully) measured, or '' when every route was. */
function notCheckedReason(next) {
  if (next.state === 'dev') return next.reason;
  const bits = [];
  if (next.unreadable.length) bits.push(`unreadable manifest ${next.unreadable.join(', ')}`);
  if (next.unmeasured && next.unmeasured.length) {
    const files = [...new Set(next.unmeasured.flatMap((u) => u.missing))];
    bits.push(`${next.unmeasured.length} route(s) not measured, chunk file(s) unreadable: ${files.slice(0, 5).join(', ')}${files.length > 5 ? ', ...' : ''}`);
  }
  if (!next.routes.length && !bits.length) bits.push('production build found but no route manifest readable (app-build-manifest.json / build-manifest.json)');
  return bits.join('; ');
}

module.exports = { nextBuildState, nextFirstLoad, notCheckedReason, DEV_REASON, PAGES_FALLBACKS };
