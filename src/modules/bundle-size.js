/**
 * Bundle Size Regression — flags JS bundles exceeding size budgets.
 *
 * Reads build output from:
 *   - Next.js: .next/app-build-manifest.json + .next/build-manifest.json, judged
 *     per route (first load = the route's chunks + shared, gzipped; src/core/next-build.js).
 *     A .next with no BUILD_ID is a dev build: NOT CHECKED, never a size verdict.
 *   - Webpack: webpack-stats.json / bundle-stats.json
 *   - Vite: dist/stats.json / dist/.vite/manifest.json
 *   - esbuild/tsup: dist/ directory (scans .js files)
 *   - Generic: any stats JSON with an "assets" or "chunks" array
 *
 * Budgets (configurable via .gatetest.json bundleSize.budgets):
 *   - Initial JS per route: 50 KB (warning) / 200 KB (error)
 *   - Total page JS:       150 KB (warning) / 500 KB (error)
 *   - Largest single chunk: 100 KB (warning) / 300 KB (error)
 *
 * Also detects package.json bundlephobia-style "size" budget comments.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { nextFirstLoad, notCheckedReason } = require('../core/next-build');

const KB = 1024;

const DEFAULT_BUDGETS = {
  initialJsPerRoute:  { warning: 50 * KB,  error: 200 * KB  },
  totalPageJs:        { warning: 150 * KB, error: 500 * KB  },
  largestSingleChunk: { warning: 100 * KB, error: 300 * KB  },
};

function fmtKB(bytes) {
  return `${(bytes / KB).toFixed(1)} KB`;
}

// ─── webpack/generic stats parser ─────────────────────────────────────────

function parseWebpackStats(statsPath, unreadable) {
  try {
    const stats  = JSON.parse(fs.readFileSync(statsPath, 'utf-8'));
    const assets = stats.assets || stats.chunks || [];
    return assets
      .filter(a => (a.name || '').endsWith('.js') && a.size)
      .map(a => ({ name: a.name, size: a.size, route: null }));
  } catch { unreadable.push(path.basename(statsPath)); return []; }
}

// ─── dist directory scanner ────────────────────────────────────────────────

function scanDistDir(distDir) {
  const chunks = [];
  if (!fs.existsSync(distDir)) return chunks;
  const walk = (dir) => {
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) { walk(full); continue; }
        if (e.name.endsWith('.js') && !e.name.endsWith('.min.js')) {
          chunks.push({ name: repoRelative(distDir, full), size: fs.statSync(full).size, route: null });
        }
      }
    } catch { /* error-ok — unreadable dist entry — the chunk is not measured */ }
  };
  walk(distDir);
  return chunks;
}

// ─── module ────────────────────────────────────────────────────────────────

class BundleSize extends BaseModule {
  constructor() {
    super('bundleSize', 'Bundle Size Regression — flags JS bundles exceeding size budgets');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;
    const budgets     = (config.bundleSize || {}).budgets
      ? { ...DEFAULT_BUDGETS, ...(config.bundleSize.budgets) }
      : DEFAULT_BUDGETS;

    this._customRouteBudget = Boolean(((config.bundleSize || {}).budgets || {}).initialJsPerRoute);
    const chunks = [];
    const unreadable = []; // manifests that exist but could not be read or parsed

    // Next.js: judged per route from Next's own manifests, never summed across routes.
    const next = nextFirstLoad(projectRoot);
    if (next.state === 'dev') {
      result.addCheck('bundle-size:dev-build', true, {
        severity: 'info',
        notChecked: true,
        message: `NOT CHECKED: ${next.reason}; a dev build is unminified, so no bundle size verdict was given`,
      });
    }
    let nextJudged = false;
    if (next.state === 'prod') {
      if (next.routes.length > 0) {
        nextJudged = true;
        this._judgeNext(result, next, budgets);
      }
      unreadable.push(...next.unreadable);
      const why = notCheckedReason(next);
      if (why && !(next.routes.length === 0 && next.unreadable.length > 0)) { // a corrupt manifest keeps its own check below
        nextJudged = true; // answered: never the false "No build output found"
        result.addCheck('bundle-size:next-not-checked', true, {
          severity: 'info',
          notChecked: true,
          message: `NOT CHECKED: ${next.routes.length ? 'part of the production build' : 'the production build'} could not be measured: ${why}`,
        });
      }
    }

    // Webpack stats
    for (const statsFile of ['webpack-stats.json', 'bundle-stats.json', 'dist/stats.json']) {
      const full = path.join(projectRoot, statsFile);
      if (fs.existsSync(full)) chunks.push(...parseWebpackStats(full, unreadable));
    }

    // Vite manifest
    const viteManifest = path.join(projectRoot, 'dist', '.vite', 'manifest.json');
    if (fs.existsSync(viteManifest)) {
      try {
        const manifest = JSON.parse(fs.readFileSync(viteManifest, 'utf-8'));
        for (const [key, asset] of Object.entries(manifest)) {
          if (asset.file && asset.file.endsWith('.js')) {
            const full = path.join(projectRoot, 'dist', asset.file);
            if (fs.existsSync(full)) {
              chunks.push({ name: asset.file, size: fs.statSync(full).size, route: key });
            }
          }
        }
      } catch { unreadable.push('dist/.vite/manifest.json'); }
    }

    // Generic dist scan (if no manifest found). Without a bundler manifest
    // we cannot know these are PAGE bundles: lodash commits `dist/lodash.js`
    // (533 KB) and it is a library artefact a consumer tree-shakes, not a
    // chunk a browser downloads. Budgets designed for web apps report at
    // WARNING here — visible, never blocking (corpus gate 2026-09-02).
    let genericDist = false;
    if (chunks.length === 0) {
      const distDir = path.join(projectRoot, 'dist');
      chunks.push(...scanDistDir(distDir));
      genericDist = chunks.length > 0;
    }
    const overBudgetSeverity = genericDist ? 'warning' : 'error';
    const budgetNote = genericDist ? ' (no bundler manifest found — dist/ measured as generic output, so this is advisory)' : '';

    if (chunks.length === 0 && nextJudged) return;

    if (chunks.length === 0 && next.state === 'dev' && unreadable.length === 0) return;

    if (chunks.length === 0 && unreadable.length > 0) {
      result.addCheck('bundle-size:manifest-unreadable', true, {
        severity: 'info',
        notChecked: true,
        message: `NOT CHECKED: build manifest present but unreadable or unparseable (${unreadable.join(', ')}), so no bundle was measured`,
      });
      return;
    }

    if (chunks.length === 0) {
      result.addCheck('bundle-size:no-build-output', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No build output found — run a build first to enable bundle size analysis',
      });
      return;
    }

    let issueCount = 0;

    // Largest single chunk
    const largest = chunks.reduce((a, b) => (b.size > a.size ? b : a), chunks[0]);
    if (largest.size > budgets.largestSingleChunk.error) {
      issueCount++;
      result.addCheck('bundle-size:largest-chunk-error', false, {
        severity: overBudgetSeverity,
        message: `Largest JS chunk \`${largest.name}\` is ${fmtKB(largest.size)} raw — exceeds ${fmtKB(budgets.largestSingleChunk.error)} error budget${budgetNote}`,
        fix: 'Use dynamic import() to code-split this chunk. Identify large dependencies with `npm run analyze` or `npx source-map-explorer`.',
      });
    } else if (largest.size > budgets.largestSingleChunk.warning) {
      issueCount++;
      result.addCheck('bundle-size:largest-chunk-warning', false, {
        severity: 'warning',
        message: `Largest JS chunk \`${largest.name}\` is ${fmtKB(largest.size)} raw — approaching ${fmtKB(budgets.largestSingleChunk.warning)} budget`,
        fix: 'Consider splitting this chunk with dynamic import().',
      });
    }

    // Total JS size
    const totalSize = chunks.reduce((sum, c) => sum + c.size, 0);
    if (totalSize > budgets.totalPageJs.error) {
      issueCount++;
      result.addCheck('bundle-size:total-error', false, {
        severity: overBudgetSeverity,
        message: `Total JS output is ${fmtKB(totalSize)} raw — exceeds ${fmtKB(budgets.totalPageJs.error)} error budget${budgetNote}`,
        fix: 'Audit large dependencies with `npx bundlephobia`. Remove unused libraries. Use tree-shakeable alternatives.',
      });
    } else if (totalSize > budgets.totalPageJs.warning) {
      issueCount++;
      result.addCheck('bundle-size:total-warning', false, {
        severity: 'warning',
        message: `Total JS output is ${fmtKB(totalSize)} raw — approaching ${fmtKB(budgets.totalPageJs.warning)} budget`,
        fix: 'Review large dependencies and consider lazy loading non-critical code.',
      });
    }

    // Per-route initial JS (Next.js specific)
    const routeChunks = chunks.filter(c => c.route);
    const routeSizes  = new Map();
    for (const c of routeChunks) {
      const current = routeSizes.get(c.route) || 0;
      routeSizes.set(c.route, current + c.size);
    }

    for (const [route, size] of routeSizes) {
      if (size > budgets.initialJsPerRoute.error) {
        issueCount++;
        result.addCheck(`bundle-size:route-error:${route}`, false, {
          severity: 'error',
          message: `Route \`${route}\` initial JS is ${fmtKB(size)} raw — exceeds ${fmtKB(budgets.initialJsPerRoute.error)} per-route budget`,
          fix: `Move non-critical code for route \`${route}\` behind dynamic import(). Split heavy components.`,
        });
      } else if (size > budgets.initialJsPerRoute.warning) {
        issueCount++;
        result.addCheck(`bundle-size:route-warning:${route}`, false, {
          severity: 'warning',
          message: `Route \`${route}\` initial JS is ${fmtKB(size)} raw — approaching per-route budget`,
          fix: `Consider lazy-loading heavy components in \`${route}\`.`,
        });
      }
    }

    result.addCheck('bundle-size:summary', true, {
      severity: 'info',
      message: `Bundle analysis: ${chunks.length} chunks, total ${fmtKB(totalSize)}, largest ${fmtKB(largest.size)}`,
    });

    if (issueCount === 0) {
      result.addCheck('bundle-size:within-budget', true, {
        severity: 'info',
        message: `All ${chunks.length} JS chunk(s) within size budgets (total: ${fmtKB(totalSize)})`,
      });
    }
  }

  _judgeNext(result, next, budgets) {
    const gz = (n) => `${fmtKB(n)} gzip`;
    // Next's own React baseline is ~100 KB gzip, so the generic 50 KB warning would fire on every route:
    // unless the repo set its own per-route budget, warn at 75% of the error budget.
    const per = this._customRouteBudget ? budgets.initialJsPerRoute : { error: budgets.initialJsPerRoute.error, warning: budgets.initialJsPerRoute.error * 0.75 };
    let issues = 0;
    for (const r of next.routes) {
      if (r.js > per.error) {
        issues++;
        result.addCheck(`bundle-size:route-error:${r.route}`, false, {
          severity: 'error',
          message: `Route \`${r.route}\` first-load JS is ${gz(r.js)} (${r.router} router; its chunks plus shared, deduplicated) — exceeds ${gz(per.error)} per-route budget`,
          fix: `Move non-critical code for route \`${r.route}\` behind dynamic import(). Split heavy components.`,
        });
      } else if (r.js > per.warning) {
        issues++;
        result.addCheck(`bundle-size:route-warning:${r.route}`, false, {
          severity: 'warning',
          message: `Route \`${r.route}\` first-load JS is ${gz(r.js)} (${r.router} router) — approaching ${gz(per.warning)} per-route budget`,
          fix: `Consider lazy-loading heavy components in \`${r.route}\`.`,
        });
      }
    }
    const files = new Map();
    for (const r of next.routes) for (const f of r.files) if (f.endsWith('.js') && !files.has(f)) files.set(f, next.sizeOf(f));
    const [bigName, bigSize] = [...files].reduce((a, b) => (b[1] > a[1] ? b : a), ['', 0]);
    // The generic chunk budget is raw KB; first-load chunks are gzip, so compare against the same number as gzip
    // (a stricter-than-raw yardstick would only ever be looser here, never a false error).
    const lc = budgets.largestSingleChunk;
    if (bigSize > lc.error) {
      issues++;
      result.addCheck('bundle-size:largest-chunk-error', false, {
        severity: 'error',
        message: `Largest first-load JS chunk \`${bigName}\` is ${gz(bigSize)} — exceeds ${gz(lc.error)} error budget`,
        fix: 'Use dynamic import() to code-split this chunk. Identify large dependencies with `npm run analyze` or `npx source-map-explorer`.',
      });
    } else if (bigSize > lc.warning) {
      issues++;
      result.addCheck('bundle-size:largest-chunk-warning', false, {
        severity: 'warning',
        message: `Largest first-load JS chunk \`${bigName}\` is ${gz(bigSize)} — approaching ${gz(lc.warning)} budget`,
        fix: 'Consider splitting this chunk with dynamic import().',
      });
    }
    const top = next.heaviestJs;
    result.addCheck('bundle-size:summary', true, {
      severity: 'info',
      message: `Next.js per-route first-load JS (gzip): ${next.routes.length} route(s), heaviest \`${top.route}\` ${gz(top.js)}`,
    });
    if (issues === 0) {
      result.addCheck('bundle-size:within-budget', true, {
        severity: 'info',
        message: `All ${next.routes.length} route(s) within first-load JS budgets (heaviest \`${top.route}\`: ${gz(top.js)})`,
      });
    }
  }
}

module.exports = BundleSize;
