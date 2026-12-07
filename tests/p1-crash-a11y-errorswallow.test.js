'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');

const AccessibilityModule = require('../src/modules/accessibility');
const { hasRafLoop, htmlTagLang } = AccessibilityModule;
const ErrorSwallowModule = require('../src/modules/error-swallow');
const { createNeverRejects } = require('../src/core/never-rejects');
const { DEFAULT_MAX_MODULE_FILE_BYTES } = require('../src/core/module-file-guard');
const { ScanLimits } = require('../src/core/scan-limits');

function makeResult() {
  const checks = [];
  return {
    checks,
    addCheck(name, passed, meta = {}) { checks.push({ name, passed, ...meta }); },
  };
}

function withTempDir(prefix, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const write = (rel, content) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  const writeOversize = (rel, bytes = DEFAULT_MAX_MODULE_FILE_BYTES + 1024) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, '');
    fs.truncateSync(full, bytes);
    return full;
  };
  const writeBrokenSymlink = (rel) => {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.symlinkSync(path.join(dir, 'does-not-exist-target'), full);
    return full;
  };
  return Promise.resolve()
    .then(() => fn({ dir, write, writeOversize, writeBrokenSymlink }))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('P1 crash hardening — accessibility (#31471)', () => {
  it('handles null/undefined/invalid config, null result, missing projectRoot, and URL-only scan without falling back to cwd', () => withTempDir('gt-a11y-cfg-', async ({ dir }) => {
    const mod = new AccessibilityModule();
    await assert.doesNotReject(() => mod.run(null, null));

    for (const badCfg of [null, undefined, {}, { projectRoot: '   ' }, { projectRoot: 123 }]) {
      const res = makeResult();
      await assert.doesNotReject(() => mod.run(res, badCfg));
      assert.ok(res.checks.some((c) => c.notChecked === true && c.passed === false), `invalid config (${JSON.stringify(badCfg)}) records notChecked`);
      assert.equal(res.checks.filter((c) => c.passed === true).length, 0, `invalid config (${JSON.stringify(badCfg)}) must not emit false clean`);
    }

    const urlOnly = makeResult();
    await assert.doesNotReject(() => mod.run(urlOnly, { projectRoot: dir, targetUrl: 'https://example.com' }));
    assert.ok(urlOnly.checks.some((c) => c.notChecked === true && c.passed === false), 'URL-only scan records notChecked');
  }));

  it('records notChecked on oversize HTML/JSX/CSS and unreadable/ENOENT files while still flagging adjacent real img-alt defects', () => withTempDir('gt-a11y-oom-', async ({ dir, write, writeOversize, writeBrokenSymlink }) => {
    writeOversize('src/huge.jsx');
    writeOversize('styles/huge.css');
    const brokenHtml = writeBrokenSymlink('src/broken.html');
    const missingCss = path.join(dir, 'styles/vanished.css');
    write('src/good-check.html', '<html lang="en"><head><title>t</title></head><body><main><img src="x.png"></main></body></html>');

    const mod = new AccessibilityModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const origCollect = mod._collectFiles.bind(mod);
    mod._collectFiles = (root, exts, ...rest) => {
      const files = origCollect(root, exts, ...rest);
      if (exts.includes('.html')) files.push(brokenHtml);
      if (exts.includes('.css')) files.push(missingCss);
      return files;
    };
    const res = makeResult();
    await mod.run(res, { projectRoot: dir });

    const ncHtml = res.checks.find((c) => c.name === 'a11y:not-checked:src/huge.jsx');
    assert.ok(ncHtml && ncHtml.notChecked === true && ncHtml.passed === false && ncHtml.reason === 'oversize', 'oversize JSX recorded as notChecked');
    const ncCss = res.checks.find((c) => c.name === 'a11y:not-checked:styles/huge.css');
    assert.ok(ncCss && ncCss.notChecked === true && ncCss.passed === false && ncCss.reason === 'oversize', 'oversize CSS recorded as notChecked');
    const ncBroken = res.checks.find((c) => c.name === 'a11y:not-checked:src/broken.html');
    assert.ok(ncBroken && ncBroken.notChecked === true && ncBroken.passed === false && ncBroken.reason === 'read-error', 'broken symlink HTML recorded as notChecked');
    const ncMissing = res.checks.find((c) => c.name === 'a11y:not-checked:styles/vanished.css');
    assert.ok(ncMissing && ncMissing.notChecked === true && ncMissing.passed === false && ncMissing.reason === 'read-error', 'ENOENT CSS recorded as notChecked');
    // Preservation / negative-deaf control: real defect in adjacent file STILL fires
    assert.ok(res.checks.some((c) => c.name === 'a11y:img-alt:src/good-check.html' && !c.passed), 'adjacent img missing alt still fires');
  }));

  it('handles component names with $ and . plus $ next/document alias without RegExp crash', () => withTempDir('gt-a11y-re-', async ({ dir, write }) => {
    write('src/Form.tsx', [
      'import { Html as $Doc } from "next/document";',
      'export function Page() {',
      '  return (<$Doc><head><title>T</title></head><body><Foo.Field label="X" id="a"><input id="a" /></Foo.Field><$Input /></body></$Doc>);',
      '}',
    ].join('\n'));

    const mod = new AccessibilityModule();
    const res = makeResult();
    await assert.doesNotReject(() => mod.run(res, { projectRoot: dir }));
    assert.ok(res.checks.some((c) => c.name === 'a11y:html-lang:src/Form.tsx' && !c.passed), 'escaped $Doc alias still flags missing lang');
  }));

  it('htmlTagLang returns false safely on malformed tags without null-deref', () => {
    assert.equal(htmlTagLang('not a tag', 0), false);
    assert.equal(htmlTagLang('<>', 0), false);
    assert.equal(htmlTagLang('<', 0), false);
    assert.equal(htmlTagLang('', 0), false);
    assert.equal(htmlTagLang('<html lang="en">', 0), true);
  });

  it('hasRafLoop short-circuits before allocating Int32Array when requestAnimationFrame is absent', () => {
    const big = 'function noop() { return 1 + 2; }\n'.repeat(100000);
    const RealInt32Array = global.Int32Array;
    let allocations = 0;
    global.Int32Array = class SpyInt32Array extends RealInt32Array {
      constructor(...args) { allocations += 1; super(...args); }
    };
    try {
      const t0 = Date.now();
      assert.equal(hasRafLoop(big), false);
      assert.equal(allocations, 0, 'must not allocate Int32Array without requestAnimationFrame');
      assert.ok(Date.now() - t0 < 500, 'fast path finishes immediately');
      // Positive control: real rAF loop still detected
      assert.equal(hasRafLoop('function tick() { requestAnimationFrame(tick); }'), true);
      assert.ok(allocations > 0, 'real rAF file allocates bracket table');
    } finally {
      global.Int32Array = RealInt32Array;
    }
  });

  it('deduplicates a11y:not-checked entries when oversize hooks or components are referenced multiple times', () => withTempDir('gt-a11y-dedup-', async ({ dir, write, writeOversize }) => {
    writeOversize('src/useMotion.ts');
    writeOversize('src/BigInput.jsx');
    write('src/PageA.tsx', 'import { useReducedMotion } from "./useMotion";\nimport { BigInput } from "./BigInput";\nexport function PageA(el) { const m = useReducedMotion(); if (!m) el.animate([]); return <main><BigInput /></main>; }\n');
    write('src/PageB.tsx', 'import { useReducedMotion } from "./useMotion";\nimport { BigInput } from "./BigInput";\nexport function PageB(el) { const m = useReducedMotion(); if (!m) el.animate([]); return <main><BigInput /></main>; }\n');
    const mod = new AccessibilityModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const res = makeResult();
    await mod.run(res, { projectRoot: dir });
    const hookChecks = res.checks.filter((c) => c.name === 'a11y:not-checked:src/useMotion.ts');
    const compChecks = res.checks.filter((c) => c.name === 'a11y:not-checked:src/BigInput.jsx');
    assert.equal(hookChecks.length, 1, 'oversize imported hook emits exactly one not-checked entry');
    assert.equal(compChecks.length, 1, 'oversize component scanned and imported emits exactly one not-checked entry');
  }));

  it('_runLive handles result without .checks array accurately (clean + failing) and catches unexpected audit errors', () => {
    const mod = new AccessibilityModule();
    const cleanSeen = [];
    const minimalClean = { addCheck(name, passed, meta = {}) { cleanSeen.push({ name, passed, ...meta }); } };
    assert.doesNotThrow(() => mod._runLive({ url: 'https://example.com', html: '<html lang="en"><head></head><body><main><p>ok</p></main></body></html>' }, minimalClean));
    const cleanSummary = cleanSeen.find((c) => c.name === 'a11y:live-summary');
    assert.ok(cleanSummary && cleanSummary.passed === true && /no issues found/.test(cleanSummary.message));

    const failSeen = [];
    const minimalFail = { addCheck(name, passed, meta = {}) { failSeen.push({ name, passed, ...meta }); } };
    assert.doesNotThrow(() => mod._runLive({ url: 'https://example.com/bad-img', html: '<html><head></head><body><main><img src="a.png"></main></body></html>' }, minimalFail));
    const failSummary = failSeen.find((c) => c.name === 'a11y:live-summary');
    const failedCount = failSeen.filter((c) => !c.passed).length;
    assert.ok(failedCount > 0, 'failing live page emits failing checks');
    assert.ok(failSummary && failSummary.message.includes(`${failedCount} issue(s) found`), 'live summary reports real failed count when result has no .checks array');

    const throwingMod = new AccessibilityModule();
    throwingMod._auditLivePage = () => { throw new Error('boom'); };
    const errRes = makeResult();
    assert.doesNotThrow(() => throwingMod._runLive({ url: 'https://example.com/bad', html: '<html></html>' }, errRes));
    assert.ok(errRes.checks.some((c) => c.name === 'a11y:not-checked:https://example.com/bad' && c.notChecked === true));
  });

  it('_checkLiveContrast guards null config, skips hosted repo URLs, and never throws if browser.close() rejects in finally', async () => {
    const mod = new AccessibilityModule();
    const rNull = makeResult();
    await assert.doesNotReject(() => mod._checkLiveContrast(null, rNull));
    assert.ok(rNull.checks.some((c) => c.name === 'a11y:contrast-live'));

    const rHosted = makeResult();
    mod.hosted = true;
    await mod._checkLiveContrast({ url: 'http://127.0.0.1:1234' }, rHosted);
    mod.hosted = false;
    const hostedCheck = rHosted.checks.find((c) => c.name === 'a11y:contrast-live');
    assert.ok(hostedCheck && hostedCheck.notChecked === true && hostedCheck.passed === false, 'hosted repo URL skipped with notChecked: true');

    // Playwright unavailable branch: records notChecked: true without throwing
    const origLoad = Module._load;
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'playwright') { const e = new Error('Cannot find module playwright'); e.code = 'MODULE_NOT_FOUND'; throw e; }
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      const rNoPw = makeResult();
      await assert.doesNotReject(() => mod._checkLiveContrast({ url: 'https://example.com' }, rNoPw));
      const noPwCheck = rNoPw.checks.find((c) => c.name === 'a11y:contrast-live');
      assert.ok(noPwCheck && noPwCheck.notChecked === true && noPwCheck.passed === false, 'missing playwright marks notChecked: true');
    } finally {
      Module._load = origLoad;
    }

    // Crashed browser whose page.goto AND browser.close both throw in finally
    const launcherPath = require.resolve('../src/core/browser-launcher');
    const a11yPath = require.resolve('../src/modules/accessibility');
    const origLauncher = require.cache[launcherPath];
    const origA11y = require.cache[a11yPath];
    let closeCalls = 0;
    const fakeBrowser = {
      newPage: async () => ({ goto: async () => { throw new Error('Target crashed'); } }),
      close: async () => { closeCalls += 1; throw new Error('Browser already closed'); },
    };
    Module._load = function patchedLoad(request, parent, isMain) {
      if (request === 'playwright') return { chromium: {} };
      return origLoad.call(this, request, parent, isMain);
    };
    try {
      require.cache[launcherPath] = {
        id: launcherPath, filename: launcherPath, loaded: true,
        exports: { launchBrowser: async () => fakeBrowser },
      };
      delete require.cache[a11yPath];
      const FreshA11y = require(a11yPath);
      const fresh = new FreshA11y();
      fresh.hosted = false;
      const rCrash = makeResult();
      await assert.doesNotReject(() => fresh._checkLiveContrast({ url: 'https://example.com' }, rCrash));
      assert.equal(closeCalls, 1, 'finally attempted browser.close()');
      const mainCheck = rCrash.checks.find((c) => c.name === 'a11y:contrast-live');
      assert.ok(mainCheck && mainCheck.notChecked === true && mainCheck.passed === false, 'failed live contrast marks notChecked: true');
      assert.ok(rCrash.checks.some((c) => c.name === 'a11y:contrast-live:cleanup' && c.notChecked === true), 'browser.close() error captured without throwing out of finally');
    } finally {
      Module._load = origLoad;
      if (origLauncher) require.cache[launcherPath] = origLauncher; else delete require.cache[launcherPath];
      if (origA11y) require.cache[a11yPath] = origA11y; else delete require.cache[a11yPath];
    }
  });

  it('NEGATIVE control: clean HTML and CSS pass with zero findings and zero notChecked', () => withTempDir('gt-a11y-clean-', async ({ dir, write }) => {
    write('index.html', '<html lang="en"><head><title>Clean</title></head><body><main><h1>Hi</h1><img src="a.png" alt="Logo"></main></body></html>');
    write('styles.css', 'body { color: #000000; background-color: #ffffff; }');
    const res = makeResult();
    await new AccessibilityModule().run(res, { projectRoot: dir });
    assert.deepEqual(res.checks.filter((c) => !c.passed), []);
    assert.ok(!res.checks.some((c) => c.notChecked), 'clean files emit no notChecked');
  }));
});

describe('P1 crash hardening — errorSwallow (#31462) and never-rejects', () => {
  it('handles null/undefined/invalid config, null result, missing projectRoot, and URL-only scan without falling back to cwd', () => withTempDir('gt-es-cfg-', async ({ dir }) => {
    const mod = new ErrorSwallowModule();
    await assert.doesNotReject(() => mod.run(null, null));

    for (const badCfg of [null, undefined, {}, { projectRoot: '   ' }, { projectRoot: 123 }]) {
      const res = makeResult();
      await assert.doesNotReject(() => mod.run(res, badCfg));
      assert.ok(res.checks.some((c) => c.notChecked === true && c.passed === false), `invalid config (${JSON.stringify(badCfg)}) records notChecked`);
      assert.equal(res.checks.filter((c) => c.passed === true).length, 0, `invalid config (${JSON.stringify(badCfg)}) must not emit false clean`);
    }

    const urlOnly = makeResult();
    await assert.doesNotReject(() => mod.run(urlOnly, { projectRoot: dir, targetUrl: 'https://example.com' }));
    assert.ok(urlOnly.checks.some((c) => c.notChecked === true && c.passed === false), 'URL-only scan records notChecked');
  }));

  it('records notChecked on oversize/unreadable JS, propagates to summary, and still flags adjacent empty catch', () => withTempDir('gt-es-oom-', async ({ dir, write, writeOversize, writeBrokenSymlink }) => {
    writeOversize('src/huge.js');
    const brokenJs = writeBrokenSymlink('src/broken.js');
    write('src/bad.js', 'export function f() { try { doWork(); } catch (e) {} }\n');
    const mod = new ErrorSwallowModule();
    mod._scanLimits = new ScanLimits({ maxFileSize: 0, projectRoot: dir });
    const origCollect = mod._collectFiles.bind(mod);
    mod._collectFiles = (root, exts, ...rest) => [...origCollect(root, exts, ...rest), brokenJs];
    const res = makeResult();
    await mod.run(res, { projectRoot: dir });

    const nc = res.checks.find((c) => c.name === 'error-swallow:not-checked:src/huge.js');
    assert.ok(nc && nc.notChecked === true && nc.passed === false && nc.reason === 'oversize', 'oversize JS recorded as notChecked');
    const ncBroken = res.checks.find((c) => c.name === 'error-swallow:not-checked:src/broken.js');
    assert.ok(ncBroken && ncBroken.notChecked === true && ncBroken.passed === false && ncBroken.reason === 'read-error', 'broken symlink JS recorded as notChecked');
    const summary = res.checks.find((c) => c.name === 'error-swallow:summary');
    assert.ok(summary && summary.notChecked === true, 'notChecked propagates to error-swallow:summary');
    // Preservation control: adjacent empty catch STILL fires
    assert.ok(res.checks.some((c) => c.name.startsWith('error-swallow:empty-catch:src/bad.js:') && !c.passed), 'adjacent empty catch still fires');
  }));

  it('catches unexpected per-file scan errors, records notChecked, and continues scanning remaining files', () => withTempDir('gt-es-err-', async ({ dir, write }) => {
    write('src/a-crash.js', 'const x = 1;\n');
    write('src/b-real.js', 'export function g() { try { run(); } catch (err) {} }\n');
    const mod = new ErrorSwallowModule();
    const orig = mod._scanContent.bind(mod);
    mod._scanContent = (content, file, rel, root, result) => {
      if (rel.includes('a-crash')) throw new Error('unexpected parser failure');
      return orig(content, file, rel, root, result);
    };
    const res = makeResult();
    await assert.doesNotReject(() => mod.run(res, { projectRoot: dir }));
    assert.ok(res.checks.some((c) => c.name === 'error-swallow:not-checked:src/a-crash.js' && c.notChecked === true));
    assert.ok(res.checks.some((c) => c.name.startsWith('error-swallow:empty-catch:src/b-real.js:') && !c.passed));
    const summary = res.checks.find((c) => c.name === 'error-swallow:summary');
    assert.ok(summary && summary.notChecked === true);
  }));

  it('marks compensation-unchecked with notChecked: true and caps _skipElseChain iterations at 64', () => {
    const mod = new ErrorSwallowModule();
    const res = makeResult();
    mod._result = res;
    mod._hadNotChecked = false;
    const hugeLines = new Array(25000).fill('} catch (e) {');
    mod._compensationScope(hugeLines, hugeLines, 'big.ts');
    const nc = res.checks.find((c) => c.name === 'error-swallow:compensation-unchecked:big.ts:1');
    assert.ok(nc && nc.notChecked === true && nc.severity === 'info', 'compensation-unchecked has notChecked: true');

    // 70 chained else-if arms exceeds the 64-iteration cap and returns null cleanly
    const chain = [];
    for (let i = 0; i < 70; i += 1) chain.push(`else if (x === ${i}) { y = ${i}; }`);
    assert.equal(mod._skipElseChain(chain, 0, 0, chain.length), null);
    // Positive control: short else-if chain resolves normally
    const shortChain = ['else if (x === 1) { y = 1; }', 'else { y = 2; }'];
    assert.ok(mod._skipElseChain(shortChain, 0, 0, shortChain.length) !== null);
  });

  it('never-rejects skips oversize imported bundles via safeReadTextFile without OOM', () => withTempDir('gt-nr-oom-', ({ write, writeOversize }) => {
    writeOversize('bundle.js');
    const caller = write('app.js', 'import { safeLog } from "./bundle";\nsafeLog().catch(() => {});\n');
    const raw = fs.readFileSync(caller, 'utf8');
    const neverRejects = createNeverRejects();
    assert.equal(neverRejects(caller, raw, 'safeLog'), false);
  }));

  it('NEGATIVE control: clean JS passes with zero findings and summary is not marked notChecked', () => withTempDir('gt-es-clean-', async ({ dir, write }) => {
    write('src/ok.js', 'export async function ok(fn) { try { return await fn(); } catch (err) { throw err; } }\n');
    const res = makeResult();
    await new ErrorSwallowModule().run(res, { projectRoot: dir });
    assert.deepEqual(res.checks.filter((c) => !c.passed), []);
    const summary = res.checks.find((c) => c.name === 'error-swallow:summary');
    assert.ok(summary && !summary.notChecked, 'clean summary does not set notChecked');
  }));
});
