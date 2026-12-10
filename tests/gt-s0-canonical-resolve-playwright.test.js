'use strict';

// ============================================================================
// [GT-S.0] Canonical resolvePlaywright regression, parity & anti-accretion test
// ============================================================================
// Proves:
//   1. src/core/browser-launcher.js exports the single canonical resolvePlaywright().
//   2. Re-exporters (screenshot-capture.js, url-render-playwright.js) share exact identity.
//   3. Positive controls: direct load, workspace `website/` fallback via `cwd`, and `extraPaths`.
//   4. Negative controls (three-state honesty + Node 22 relativeResolveCache bypass):
//      returns null (never throws) when Playwright is absent under Module._resolveFilename
//      hooks, and every refactored browser module reports NOT CHECKED (never fake PASSED).
//   5. Permanent anti-accretion guard: 0 local `function resolvePlaywright` definitions
//      outside src/core/browser-launcher.js anywhere under src/core/ or src/modules/.
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const browserLauncher = require('../src/core/browser-launcher');
const screenshotCapture = require('../src/core/screenshot-capture');
const urlRenderPlaywright = require('../src/core/url-render-playwright');

const ROOT = path.join(__dirname, '..');

function writeFakePlaywright(baseDir, marker) {
  const pkgDir = path.join(baseDir, 'node_modules', 'playwright');
  fs.mkdirSync(pkgDir, { recursive: true });
  const entry = path.join(pkgDir, 'index.js');
  fs.writeFileSync(entry, `'use strict';\nmodule.exports = { __marker: ${JSON.stringify(marker)}, chromium: {} };\n`, 'utf8');
  return entry;
}

function withResolveHook(handler, fn) {
  const originalResolve = Module._resolveFilename;
  Module._resolveFilename = function hookedResolve(request, parent, isMain, options) {
    return handler(originalResolve, this, request, parent, isMain, options);
  };
  try {
    return fn();
  } finally {
    Module._resolveFilename = originalResolve;
  }
}

function moduleNotFound(request) {
  const err = new Error(`Cannot find module '${request}'`);
  err.code = 'MODULE_NOT_FOUND';
  return err;
}

describe('[GT-S.0] canonical resolvePlaywright', () => {
  it('exports resolvePlaywright from browser-launcher and preserves identity in core re-exporters', () => {
    assert.equal(typeof browserLauncher.resolvePlaywright, 'function');
    assert.strictEqual(screenshotCapture.resolvePlaywright, browserLauncher.resolvePlaywright);
    assert.strictEqual(urlRenderPlaywright.resolvePlaywright, browserLauncher.resolvePlaywright);
  });

  it('positive control: resolves Playwright via direct load and respects Node 22 _resolveFilename hooks', () => {
    const dirA = makeTempDir('gt-s0-pw-a-');
    const dirB = makeTempDir('gt-s0-pw-b-');
    const entryA = writeFakePlaywright(dirA, 'direct-a');
    const entryB = writeFakePlaywright(dirB, 'direct-b');

    try {
      const loadedA = withResolveHook((orig, ctx, req, parent, isMain, opts) => {
        if (req === 'playwright') return entryA;
        return orig.call(ctx, req, parent, isMain, opts);
      }, () => browserLauncher.resolvePlaywright());
      assert.equal(loadedA && loadedA.__marker, 'direct-a');

      // Re-hook immediately in the same process: Node 22 relativeResolveCache must NOT
      // serve stale entryA when _resolveFilename now points to entryB or throws.
      const loadedB = withResolveHook((orig, ctx, req, parent, isMain, opts) => {
        if (req === 'playwright') return entryB;
        return orig.call(ctx, req, parent, isMain, opts);
      }, () => browserLauncher.resolvePlaywright());
      assert.equal(loadedB && loadedB.__marker, 'direct-b');

      const missing = withResolveHook((orig, ctx, req, parent, isMain, opts) => {
        if (req === 'playwright') throw moduleNotFound(req);
        return orig.call(ctx, req, parent, isMain, opts);
      }, () => browserLauncher.resolvePlaywright());
      assert.strictEqual(missing, null);
    } finally {
      delete require.cache[entryA];
      delete require.cache[entryB];
    }
  });

  it('positive control: falls back to cwd/website and extraPaths when direct resolution fails', () => {
    const workspaceRoot = makeTempDir('gt-s0-pw-ws-');
    const websiteDir = path.join(workspaceRoot, 'website');
    const websiteEntry = writeFakePlaywright(websiteDir, 'website-fallback');

    const extraDir = makeTempDir('gt-s0-pw-extra-');
    const extraEntry = writeFakePlaywright(extraDir, 'extra-fallback');

    try {
      const fromWebsite = withResolveHook((orig, ctx, req, parent, isMain, opts) => {
        if (req === 'playwright') {
          if (!opts || !Array.isArray(opts.paths) || opts.paths[0] !== websiteDir) {
            throw moduleNotFound(req);
          }
        }
        return orig.call(ctx, req, parent, isMain, opts);
      }, () => browserLauncher.resolvePlaywright({ cwd: workspaceRoot }));
      assert.equal(fromWebsite && fromWebsite.__marker, 'website-fallback');

      const fromExtra = withResolveHook((orig, ctx, req, parent, isMain, opts) => {
        if (req === 'playwright') {
          if (!opts || !Array.isArray(opts.paths) || opts.paths[0] !== extraDir) {
            throw moduleNotFound(req);
          }
        }
        return orig.call(ctx, req, parent, isMain, opts);
      }, () => browserLauncher.resolvePlaywright({ extraPaths: [extraDir] }));
      assert.equal(fromExtra && fromExtra.__marker, 'extra-fallback');
    } finally {
      delete require.cache[websiteEntry];
      delete require.cache[extraEntry];
    }
  });

  it('negative control (three-state honesty): returns null without throwing and browser modules report NOT CHECKED', async () => {
    const moduleSpecs = [
      ['console-errors.js', 'consoleErrors'],
      ['cross-browser.js', 'crossBrowser'],
      ['performance-budget.js', 'performanceBudget'],
      ['form-testing.js', 'formTesting'],
      ['interactive-elements.js', 'interactiveElements'],
      ['design-system-compliance.js', 'designSystemCompliance'],
      ['mobile-rendering.js', 'mobileRendering'],
      ['runtime-errors.js', 'runtimeErrors'],
    ];

    const originalResolve = Module._resolveFilename;
    Module._resolveFilename = function blockedPlaywright(request, parent, isMain, options) {
      if (request === 'playwright') throw moduleNotFound(request);
      return originalResolve.call(this, request, parent, isMain, options);
    };

    try {
      assert.strictEqual(browserLauncher.resolvePlaywright(), null);
      assert.strictEqual(browserLauncher.resolvePlaywright(null), null);

      for (const [fileName, modName] of moduleSpecs) {
        const ModClass = require(path.join(ROOT, 'src', 'modules', fileName));
        const mod = new ModClass();
        const checks = [];
        const result = { addCheck: (name, passed, details) => checks.push({ name, passed, details }) };
        const config = {
          getModuleConfig: () => ({ url: 'https://example.com' }),
          get: () => undefined,
        };
        await mod.run(result, config);
        assert.equal(checks.length, 1, `${fileName} should emit exactly one NOT CHECKED entry`);
        assert.equal(checks[0].name, `${modName}:not-checked`, `${fileName} check name`);
        assert.equal(checks[0].passed, false, `${fileName} must never fake PASSED when Playwright is absent`);
        assert.equal(checks[0].details.notChecked, true, `${fileName} must set notChecked: true`);
      }
    } finally {
      Module._resolveFilename = originalResolve;
    }
  });

  it('permanent anti-accretion guard: 0 local resolvePlaywright definitions remain under src/core/ and src/modules/', () => {
    const scanDirs = [path.join(ROOT, 'src', 'core'), path.join(ROOT, 'src', 'modules')];
    const canonicalRel = 'src/core/browser-launcher.js';
    const localDefs = [];

    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
        const rel = path.relative(ROOT, full).replace(/\\/g, '/');
        if (rel === canonicalRel) continue;
        const src = fs.readFileSync(full, 'utf8');
        if (/\bfunction\s+resolvePlaywright\b|\b(?:const|let|var)\s+resolvePlaywright\s*=/.test(src)) {
          localDefs.push(rel);
        }
      }
    };

    for (const dir of scanDirs) walk(dir);
    assert.deepEqual(localDefs, [], `Duplicate resolvePlaywright definitions found: ${localDefs.join(', ')}`);
  });
});
