'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const uiVerify = require('../scripts/ops/ui-screenshot-verify');
const e2eReport = require('../scripts/ops/e2e-nightly-report');
const { PNG_MAGIC, hasPngMagic, parsePngDimensions, auditRepoIdeExtension } = require('../src/core/ide-extension-packaging');

const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMinimalPng(width = 1440, height = 900) {
  const ihdr = Buffer.alloc(16);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'ascii');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  return Buffer.concat([PNG_MAGIC, ihdr]);
}

function makeStubPlaywright({ httpStatus = 200, overflow = false } = {}) {
  return () => ({
    chromium: {
      launch: async () => ({
        newContext: async ({ viewport }) => ({
          newPage: async () => ({
            goto: async () => ({ status: () => httpStatus }),
            evaluate: async () => overflow,
            screenshot: async ({ path: outPath }) => {
              fs.writeFileSync(outPath, makeMinimalPng(viewport.width, viewport.height));
            },
          }),
          close: async () => {},
        }),
        close: async () => {},
      }),
    },
  });
}

describe('Bundle W7 — GT-F.136 DESIGN.md craft rules & ui-screenshot-verify', () => {
  it('DESIGN.md documents all 5 GT-F.136 craft rules and browser verification paths', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'DESIGN.md'), 'utf8');
    for (const needle of [
      'focus-visible', 'transition-all', '<= 300ms', 'transform', 'opacity',
      'prefers-reduced-motion: reduce', '@media (hover: hover)',
      'src/core/ui-taste-rules.js', 'scripts/ops/ui-taste-check.js',
      'scripts/ops/ui-screenshot-verify.js', 'docs/design/frames/',
      'website/app/data/design-register.json',
    ]) {
      assert.ok(doc.includes(needle), `DESIGN.md missing "${needle}"`);
    }
  });

  it('resolveRoutesFromFiles maps App Router static pages and flags dynamic routes honestly', () => {
    const res = uiVerify.resolveRoutesFromFiles([
      'website/app/page.tsx',
      'website/app/(marketing)/docs/page.tsx',
      'website/app/for/[country]/page.tsx',
      'website/app/components/Nav.tsx',
    ]);
    assert.deepEqual(res.routes, ['/', '/docs']);
    assert.deepEqual(res.skippedDynamic, ['website/app/for/[country]/page.tsx']);
  });

  it('control pair: clean UI + stubbed Playwright + valid references PASS; sloppy/overflow/corrupt BLOCK; missing deps NOT CHECKED', async () => {
    const tmp = makeTempDir('gt-w7-ui-');
    try {
      const cleanDir = path.join(tmp, 'clean');
      const sloppyDir = path.join(tmp, 'sloppy');
      const outDir = path.join(tmp, 'out');
      const refDir = path.join(tmp, 'ref');
      fs.mkdirSync(cleanDir, { recursive: true });
      fs.mkdirSync(sloppyDir, { recursive: true });
      fs.mkdirSync(refDir, { recursive: true });
      fs.writeFileSync(path.join(cleanDir, 'Good.tsx'),
        'export const Good = () => <button className="transition-opacity duration-200 outline-none focus-visible:ring-2 motion-reduce:transition-none">Go</button>;\n');
      fs.writeFileSync(path.join(sloppyDir, 'Bad.tsx'),
        'export const Bad = () => <button className="transition-all duration-700 outline-none animate-pulse">Bad</button>;\n');
      fs.writeFileSync(path.join(refDir, 'home-1440.png'), makeMinimalPng(1440, 900));
      fs.writeFileSync(path.join(refDir, 'home-390.png'), makeMinimalPng(390, 844));

      const passed = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: refDir },
        { loadPlaywrightFn: makeStubPlaywright() },
      );
      assert.equal(passed.status, 'passed');
      assert.equal(uiVerify.exitCodeFor(passed.status), 0);
      assert.equal(passed.screenshots.captures.length, 2);
      assert.ok(fs.existsSync(path.join(outDir, 'home-1440.png')));
      assert.ok(fs.existsSync(path.join(outDir, 'home-390.png')));

      const tasteBlocked = await uiVerify.runVerify(
        { target: sloppyDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: refDir },
        { loadPlaywrightFn: makeStubPlaywright() },
      );
      assert.equal(tasteBlocked.status, 'blocked');
      assert.equal(uiVerify.exitCodeFor(tasteBlocked.status), 1);

      const overflowBlocked = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: refDir },
        { loadPlaywrightFn: makeStubPlaywright({ overflow: true }) },
      );
      assert.equal(overflowBlocked.status, 'blocked');
      assert.ok(overflowBlocked.screenshots.findings.some((f) => f.code === 'horizontal_overflow'));

      fs.writeFileSync(path.join(refDir, 'home-390.png'), 'not-a-png');
      const badRef = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: refDir },
        { loadPlaywrightFn: makeStubPlaywright() },
      );
      assert.equal(badRef.status, 'blocked');
      assert.ok(badRef.screenshots.findings.some((f) => f.code === 'reference_invalid_png'));

      const noBase = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: null, outDir, referenceDir: null },
        { loadPlaywrightFn: makeStubPlaywright() },
      );
      assert.equal(noBase.status, 'not_checked');
      assert.equal(noBase.screenshots.reason, 'no_base_url');
      assert.equal(uiVerify.exitCodeFor(noBase.status), 2);

      const noPw = await uiVerify.runVerify(
        { target: cleanDir, routes: ['/'], changedFiles: [], baseUrl: 'http://127.0.0.1:3000', outDir, referenceDir: null },
        { loadPlaywrightFn: () => null },
      );
      assert.equal(noPw.status, 'not_checked');
      assert.equal(noPw.screenshots.reason, 'playwright_unavailable');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('CLI smoke test reports honest NOT CHECKED without --base-url and rejects invalid --base-url', () => {
    const cli = path.join(REPO_ROOT, 'scripts', 'ops', 'ui-screenshot-verify.js');
    const nc = spawnSync(process.execPath, [cli, '--target', 'website/app/components', '--routes', '/', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000 });
    const parsed = JSON.parse(nc.stdout);
    assert.equal(parsed.taste.checked, true);
    assert.equal(parsed.screenshots.status, 'not_checked');
    assert.equal(parsed.screenshots.reason, 'no_base_url');
    assert.ok(nc.status === 1 || nc.status === 2);

    const bad = spawnSync(process.execPath, [cli, '--base-url', 'ftp://invalid.local'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /Invalid --base-url/);
  });

  it('audit #1 control pair: validateBaseUrl, parseArgs, and runScreenshotStage block SSRF/non-loopback URLs and allow loopback', async () => {
    const rejected = [
      'http://169.254.169.254',
      'https://evil.example.com',
      'http://10.0.0.1:8080',
      'http://localhost@evil.com',
      'http://',
      'file:///etc/passwd',
      'http://127.0.0.1:3000/subpath',
      'http://127.0.0.1:3000?x=1',
      'http://127.0.0.1:3000#hash',
      '',
    ];
    for (const badUrl of rejected) {
      assert.equal(uiVerify.validateBaseUrl(badUrl).ok, false, `expected reject: ${badUrl}`);
      assert.throws(() => uiVerify.parseArgs(['--base-url', badUrl]), /Invalid --base-url/, `parseArgs should reject ${badUrl}`);
    }

    for (const okUrl of ['http://127.0.0.1:3000', 'http://localhost:3000', 'http://[::1]:3000', 'https://localhost:3443/']) {
      const v = uiVerify.validateBaseUrl(okUrl);
      assert.equal(v.ok, true, `expected accept: ${okUrl}`);
      assert.equal(uiVerify.parseArgs(['--base-url', okUrl]).baseUrl, v.origin);
    }

    let launched = false;
    const guardStub = () => ({ chromium: { launch: async () => { launched = true; throw new Error('must not launch'); } } });
    for (const badUrl of ['file:///etc/passwd', 'http://169.254.169.254']) {
      const res = await uiVerify.runScreenshotStage({
        baseUrl: badUrl, routes: ['/'], outDir: path.join(os.tmpdir(), 'gt-w7-ssrf'), loadPlaywrightFn: guardStub,
      });
      assert.equal(res.status, 'blocked', badUrl);
      assert.equal(res.checked, false, badUrl);
      assert.equal(launched, false, `must not launch Chromium for ${badUrl}`);
      assert.ok(res.findings.length >= 1, badUrl);
    }
  });

  it('audit #2 control pair: null page.goto() response emits no_http_response (never 200) and empty viewports returns not_checked', async () => {
    const tmp = makeTempDir('gt-w7-honesty-');
    try {
      const emptyVp = await uiVerify.runScreenshotStage({
        baseUrl: 'http://127.0.0.1:3000', routes: ['/'], outDir: tmp, viewports: [], loadPlaywrightFn: makeStubPlaywright(),
      });
      assert.equal(emptyVp.status, 'not_checked');
      assert.equal(emptyVp.reason, 'no_viewports_specified');
      assert.equal(emptyVp.checked, false);

      const nullRespPw = () => ({
        chromium: {
          launch: async () => ({
            newContext: async ({ viewport }) => ({
              newPage: async () => ({
                goto: async () => null,
                evaluate: async () => false,
                screenshot: async ({ path: outPath }) => { fs.writeFileSync(outPath, makeMinimalPng(viewport.width, viewport.height)); },
              }),
              close: async () => {},
            }),
            close: async () => {},
          }),
        },
      });
      const res = await uiVerify.runScreenshotStage({
        baseUrl: 'http://127.0.0.1:3000', routes: ['/'], outDir: tmp, loadPlaywrightFn: nullRespPw,
      });
      assert.equal(res.status, 'blocked');
      assert.ok(res.captures.every((c) => c.httpStatus === null));
      assert.ok(res.findings.some((f) => f.code === 'no_http_response'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('audit #3 control pair: defaultLoadPlaywright surfaces non-MODULE_NOT_FOUND errors distinctly and normalizeRoute handles ///', async () => {
    assert.equal(uiVerify.normalizeRoute('///'), '/');
    assert.equal(uiVerify.normalizeRoute('/'), '/');
    assert.equal(uiVerify.normalizeRoute('/docs///'), '/docs');
    assert.equal(uiVerify.normalizeRoute('pricing/'), '/pricing');
    assert.equal(uiVerify.normalizeRoute('   '), null);

    const missingRes = uiVerify.defaultLoadPlaywright('/tmp', (mod) => {
      const err = new Error(`Cannot find module '${mod}'`);
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    });
    assert.equal(missingRes.status, 'unavailable');

    const brokenRes = uiVerify.defaultLoadPlaywright('/tmp', () => {
      throw new SyntaxError('Unexpected token in playwright entry');
    });
    assert.equal(brokenRes.status, 'error');
    assert.match(brokenRes.error, /Unexpected token/);

    const stage = await uiVerify.runScreenshotStage({
      baseUrl: 'http://127.0.0.1:3000', routes: ['///'], outDir: path.join(os.tmpdir(), 'gt-w7-pw-err'),
      loadPlaywrightFn: () => brokenRes,
    });
    assert.equal(stage.status, 'not_checked');
    assert.equal(stage.reason, 'playwright_load_error');
    assert.match(stage.error, /Unexpected token/);
  });
});

describe('Bundle W7 — GT-F.21 e2e-nightly-report & docs/ops/e2e-nightly.md decision', () => {
  it('docs/ops/e2e-nightly.md carries Last updated: 2026-12-07 and verified cited paths', () => {
    const doc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ops', 'e2e-nightly.md'), 'utf8');
    assert.match(doc, /^Last updated: 2026-12-07$/m);
    assert.match(doc, /## PR-subset gating decision \(GT-F\.21\)/);
    assert.match(doc, /keep-nightly-only/);
    for (const rel of [
      'docs/ops/CI-NUMBERS.md',
      'src/core/e2e-matrix-honesty-gate.js',
      'scripts/ops/e2e-nightly-report.js',
      'scripts/ops/e2e-summary.js',
      'scripts/ops/e2e-not-checked.js',
      'website/playwright.config.ts',
      'docs/plans/build-plan.json',
    ]) {
      assert.ok(doc.includes(rel), `docs/ops/e2e-nightly.md missing "${rel}"`);
      assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `cited path missing on disk: ${rel}`);
    }
  });

  it('control pair: e2e-nightly-report handles real audit, green run + subset gate, env gap NOT CHECKED, and product BLOCKED', () => {
    const cli = path.join(REPO_ROOT, 'scripts', 'ops', 'e2e-nightly-report.js');
    const auditOnly = spawnSync(process.execPath, [cli, '--audit-only', '--json'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(auditOnly.status, 0, auditOnly.stderr);
    const auditJson = JSON.parse(auditOnly.stdout);
    assert.equal(auditJson.repoAudit.status, 'PASSED');
    assert.equal(auditJson.matrixRun.status, 'NOT CHECKED');
    assert.equal(auditJson.prGateDecision.decision, 'keep-nightly-only');

    const noResults = spawnSync(process.execPath, [cli, '--json'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
    assert.equal(noResults.status, 2);
    assert.equal(JSON.parse(noResults.stdout).status, 'NOT CHECKED');

    const tmp = makeTempDir('gt-w7-e2e-');
    try {
      const passFile = path.join(tmp, 'pass.json');
      const envGapFile = path.join(tmp, 'envgap.json');
      const failFile = path.join(tmp, 'fail.json');
      const timingsFile = path.join(tmp, 'timings.json');
      fs.writeFileSync(passFile, JSON.stringify({ passed: 512, failed: 0, skipped: 0, notChecked: 0, durationMs: 740000 }));
      fs.writeFileSync(envGapFile, JSON.stringify({ passed: 509, failed: 1, skipped: 0, notChecked: 0, failures: [{ file: 'admin-tokens.spec.ts', title: 'emoji', error: 'no colour emoji font on this host' }] }));
      fs.writeFileSync(failFile, JSON.stringify({ passed: 511, failed: 1, skipped: 0, notChecked: 0, failures: [{ file: 'landing.spec.ts', title: 'CTA', error: 'Expected 200 received 500' }] }));
      fs.writeFileSync(timingsFile, JSON.stringify({ 'landing.spec.ts': 18000, 'onboarding-landing.spec.ts': 15000, 'admin-tokens.spec.ts': 140000 }));

      const green = e2eReport.buildE2eNightlyReport({ repo: REPO_ROOT, results: passFile, timings: timingsFile, prBudgetMs: 60000, maxSubsetFiles: 3, criticalSpecs: ['landing.spec.ts', 'onboarding-landing.spec.ts'], auditOnly: false });
      assert.equal(green.status, 'PASSED');
      assert.equal(e2eReport.exitCodeFor(green.status), 0);
      assert.equal(green.prGateDecision.decision, 'gate-pr-subset');
      assert.equal(green.prGateDecision.excludedStatus, 'NOT CHECKED');

      const gap = e2eReport.buildE2eNightlyReport({ repo: REPO_ROOT, results: envGapFile, timings: null, prBudgetMs: 90000, maxSubsetFiles: null, criticalSpecs: ['landing.spec.ts'], auditOnly: false });
      assert.equal(gap.status, 'NOT CHECKED');
      assert.equal(gap.matrixRun.envGaps[0].id, 'missing-color-emoji-font');
      assert.equal(e2eReport.exitCodeFor(gap.status), 2);

      const blocked = e2eReport.buildE2eNightlyReport({ repo: REPO_ROOT, results: failFile, timings: null, prBudgetMs: 90000, maxSubsetFiles: null, criticalSpecs: ['landing.spec.ts'], auditOnly: false });
      assert.equal(blocked.status, 'BLOCKED');
      assert.equal(blocked.matrixRun.realFailures.length, 1);
      assert.equal(e2eReport.exitCodeFor(blocked.status), 1);

      const md = spawnSync(process.execPath, [cli, '--audit-only', '--markdown'], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15000 });
      assert.equal(md.status, 0);
      assert.match(md.stdout, /### Website E2E Nightly Honesty & PR-Subset Gate Report/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('Bundle W7 — GT-F.62 IDE extension packaging audit & icon verification', () => {
  it('verifies vscode-extension/images/icon.png and auditRepoIdeExtension wiring without live publishing', () => {
    const extDir = path.join(REPO_ROOT, 'vscode-extension');
    const iconBytes = fs.readFileSync(path.join(extDir, 'images', 'icon.png'));
    assert.equal(hasPngMagic(iconBytes), true);
    const dims = parsePngDimensions(iconBytes);
    assert.ok(dims && dims.width >= 128 && dims.height >= 128 && dims.width === dims.height);

    const audit = auditRepoIdeExtension(extDir);
    assert.equal(audit.checkedAssets.icon.status, 'PASSED');
    assert.equal(audit.checkedAssets.license.status, 'PASSED');
    assert.equal(audit.checkedAssets.readme.status, 'PASSED');

    const testSrc = fs.readFileSync(path.join(extDir, 'test', 'packaged-vsix.test.js'), 'utf8');
    assert.match(testSrc, /auditRepoIdeExtension/);
    assert.doesNotMatch(testSrc, /\bvsce\s+publish\b/);

    const childEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;
    const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', path.join(extDir, 'test', 'packaged-vsix.test.js')], { cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000, env: childEnv });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /GT-F\.62 extension packaging & icon audit/);
    assert.match(run.stdout, /# pass [1-9]/);
  });
});
