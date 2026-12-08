'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { spawnSync } = require('node:child_process');

const { analyzeUntrustedPageTimeouts } = require('../src/core/untrusted-page-timeout');
const { withCallTimeout } = require('../scripts/lib/playwright-call-timeout');

const REPO_ROOT = path.resolve(__dirname, '..');

const HARDENED_SCRIPTS = [
  'scripts/capture-visual-baseline.mjs',
  'scripts/generate-icons.js',
  'scripts/ops/admin-screenshots.js',
  'scripts/ops/ui-screenshot-verify.js',
  'scripts/ops/vapron-link-check.js',
  'scripts/site-v2-screenshots.js',
];

const ALL_CHECKED_FILES = [
  ...HARDENED_SCRIPTS,
  'scripts/lib/playwright-call-timeout.js',
];

describe('GT-F.146 Part 2 — hardened first-party Playwright scripts', () => {
  it('AST regression guard: all 6 Playwright scripts + timeout helper produce 0 findings', () => {
    for (const relPath of ALL_CHECKED_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      const source = fs.readFileSync(absPath, 'utf8');
      const result = analyzeUntrustedPageTimeouts(source, { filePath: relPath });
      assert.equal(result.checked, true, `${relPath} must be checked`);
      assert.equal(result.unparsed, false, `${relPath} must parse cleanly (reason=${result.reason})`);
      assert.equal(result.status, 'passed', `${relPath} expected passed, got ${result.status}`);
      assert.deepEqual(
        result.findings,
        [],
        `${relPath} has unbounded Playwright call(s): ${JSON.stringify(result.findings)}`,
      );
    }
  });

  it('Negative control: unhardened snippet with bare page.evaluate and page.screenshot STILL fires (>= 2 findings)', () => {
    const unhardened = [
      'async function capture(page) {',
      '  const title = await page.evaluate(() => document.title);',
      '  await page.screenshot({ path: "out.png", fullPage: true });',
      '  return title;',
      '}',
    ].join('\n');
    const result = analyzeUntrustedPageTimeouts(unhardened, { filePath: 'scripts/unhardened-control.js' });
    assert.equal(result.checked, true);
    assert.equal(result.unparsed, false);
    assert.equal(result.status, 'blocked');
    assert.ok(result.findings.length >= 2, `expected >= 2 findings, got ${result.findings.length}`);
    assert.deepEqual(
      result.findings.map((f) => f.method),
      ['evaluate', 'screenshot'],
    );
  });

  it('Syntax check: node --check succeeds on all 6 scripts (including ESM .mjs) and helper', () => {
    for (const relPath of ALL_CHECKED_FILES) {
      const absPath = path.join(REPO_ROOT, relPath);
      const res = spawnSync(process.execPath, ['--check', absPath], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        timeout: 15000,
      });
      assert.equal(res.status, 0, `node --check failed for ${relPath}: ${res.stderr}`);
    }
  });

  it('ESM compatibility: scripts/lib/playwright-call-timeout.js imports cleanly from ESM', async () => {
    const helperUrl = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/playwright-call-timeout.js')).href;
    const mod = await import(helperUrl);
    assert.equal(typeof mod.withCallTimeout, 'function');
    const value = await mod.withCallTimeout(Promise.resolve('esm-ok'), 1000, 'esm check');
    assert.equal(value, 'esm-ok');
  });
});

describe('scripts/lib/playwright-call-timeout.js — withCallTimeout unit tests', () => {
  it('resolves fast promises and functions and clears the timeout timer', async () => {
    let scheduled = 0;
    let cleared = 0;
    const origSetTimeout = global.setTimeout;
    const origClearTimeout = global.clearTimeout;
    global.setTimeout = (...args) => { scheduled += 1; return origSetTimeout(...args); };
    global.clearTimeout = (id) => { cleared += 1; return origClearTimeout(id); };
    try {
      const a = await withCallTimeout(Promise.resolve(42), 5000, 'fast promise');
      const b = await withCallTimeout(async () => 'fast-fn', 5000, 'fast fn');
      assert.equal(a, 42);
      assert.equal(b, 'fast-fn');
      assert.equal(scheduled, 2);
      assert.equal(cleared, 2);
    } finally {
      global.setTimeout = origSetTimeout;
      global.clearTimeout = origClearTimeout;
    }
  });

  it('rejects hanging promises with PLAYWRIGHT_CALL_TIMEOUT and cleans up timer', async () => {
    const never = new Promise(() => {});
    await assert.rejects(
      () => withCallTimeout(never, 25, 'stalled evaluate'),
      (err) => {
        assert.equal(err.code, 'PLAYWRIGHT_CALL_TIMEOUT');
        assert.match(err.message, /stalled evaluate timed out after 25ms/);
        return true;
      },
    );
  });

  it('silences late rejections from a timed-out promise without emitting unhandledRejection', async () => {
    let rejectLate;
    const latePromise = new Promise((_, reject) => { rejectLate = reject; });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        () => withCallTimeout(latePromise, 20, 'late reject op'),
        { code: 'PLAYWRIGHT_CALL_TIMEOUT' },
      );
      rejectLate(new Error('late boom after timeout'));
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('propagates synchronous errors thrown by a callback and fast promise rejections', async () => {
    await assert.rejects(
      () => withCallTimeout(() => { throw new Error('sync fail'); }, 1000, 'sync cb'),
      /sync fail/,
    );
    await assert.rejects(
      () => withCallTimeout(Promise.reject(new Error('fast fail')), 1000, 'fast rej'),
      /fast fail/,
    );
  });

  it('fails closed on non-positive or non-finite timeoutMs (0, -1, Infinity, NaN, non-number)', async () => {
    const invalidValues = [0, -1, -100, Infinity, -Infinity, NaN, '5000', null, undefined];
    for (const bad of invalidValues) {
      await assert.rejects(
        () => withCallTimeout(Promise.resolve('never'), bad, 'invalid timeout test'),
        (err) => {
          assert.equal(err.code, 'INVALID_PLAYWRIGHT_TIMEOUT');
          assert.match(err.message, /finite positive number/);
          return true;
        },
        `expected rejection for timeoutMs=${String(bad)}`,
      );
    }
  });

  it('observes rejections on an already-created promise when timeoutMs is invalid without unhandledRejection', async () => {
    let rejectAbandoned;
    const abandonedPromise = new Promise((_, reject) => { rejectAbandoned = reject; });
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      await assert.rejects(
        () => withCallTimeout(abandonedPromise, -1, 'invalid timeout abandoned promise'),
        { code: 'INVALID_PLAYWRIGHT_TIMEOUT' },
      );
      rejectAbandoned(new Error('late rejection on invalid timeout'));
      await new Promise((r) => setTimeout(r, 30));
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });
});
