'use strict';

const { describe, it } = require('node:test');
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const { doesChangeRequireChromium, auditWorkflowChromiumCache } = require('../src/core/chromium-demand-guard');

const ROOT = path.resolve(__dirname, '..');

describe('GT-1.5 doesChangeRequireChromium — control pairs and fail-closed honesty', () => {
  it('POSITIVE: flags browser, e2e, visual, playwright, chromium, website/app, and browser module diffs', () => {
    const cases = [
      'website/e2e/landing.spec.ts', 'website/app/page.tsx', 'scripts/ops/playwright-chromium.sh',
      'tests/helpers/browser.js', 'src/modules/mobile-rendering.js', 'src/modules/cross-browser.js',
      'src/modules/visual-regression.js', 'tests/mobile-clipped-text.test.js', 'tests/mcp-eyes-tools.test.js',
    ];
    for (const file of cases) {
      const res = doesChangeRequireChromium({ changedFiles: [file], suite: 'quick' });
      assert.equal(res.required, true, `expected required=true for ${file}`);
      assert.equal(res.status, 'PASSED');
      assert.ok(res.reasons.length >= 1);
    }
    const modRes = doesChangeRequireChromium({ changedFiles: ['src/modules/mobile-rendering.js', 'src/modules/cross-browser.js'] });
    assert.deepEqual(modRes.browserModulesMatched.sort(), ['crossBrowser', 'mobileRendering']);
  });

  it('POSITIVE: flags explicitly requested browser modules and browser suites', () => {
    const byMod = doesChangeRequireChromium({
      changedFiles: ['src/core/report-schema.js'],
      requestedModules: ['lint', 'mobile-rendering', 'crossBrowser'],
      suite: 'quick',
    });
    assert.equal(byMod.required, true);
    assert.equal(byMod.status, 'PASSED');
    assert.deepEqual(byMod.browserModulesMatched.sort(), ['crossBrowser', 'mobileRendering']);

    const bySuite = doesChangeRequireChromium({ changedFiles: ['src/core/report-schema.js'], suite: 'full' });
    assert.equal(bySuite.required, true);
    assert.equal(bySuite.status, 'PASSED');
    assert.match(bySuite.reasons[0], /suite "full"/);
  });

  it('NEGATIVE CONTROL: stays quiet (required=false, PASSED) for pure static/Node diffs and empty diff', () => {
    const staticRes = doesChangeRequireChromium({
      changedFiles: ['src/modules/secrets.js', 'src/core/report-schema.js', 'tests/secrets.test.js', 'docs/README.md'],
      requestedModules: ['secrets', 'lint', 'syntax'],
      suite: 'quick',
    });
    assert.deepEqual(staticRes, { required: false, reasons: [], browserModulesMatched: [], status: 'PASSED' });
    assert.deepEqual(doesChangeRequireChromium({ changedFiles: [], suite: 'standard' }), { required: false, reasons: [], browserModulesMatched: [], status: 'PASSED' });
  });

  it('FAIL-CLOSED: missing, null, or invalid changedFiles returns required=true and status NOT CHECKED', () => {
    for (const input of [{}, { changedFiles: null }, { changedFiles: undefined }, { changedFiles: ['src/a.js', ''] }, { changedFiles: [42] }]) {
      const res = doesChangeRequireChromium(input);
      assert.equal(res.required, true);
      assert.equal(res.status, 'NOT CHECKED');
      assert.ok(res.reasons.some((r) => /failing closed/i.test(r)));
    }
  });
});

describe('GT-1.5 auditWorkflowChromiumCache — control pairs and three-state honesty', () => {
  const CLEAN_WORKFLOW = [
    'name: Clean sharded CI',
    'jobs:',
    '  static-lint:',
    '    runs-on: self',
    '    steps:',
    '      - name: Npm cache key',
    '        run: echo "NPM_CACHE_HASH=abc123" >> "$GITHUB_ENV"',
    '      - name: Npm cache',
    '        uses: actions/cache@v4',
    '        with:',
    '          path: .gatetest/npm-cache',
    '          key: npm-cache-linux-${{ env.NPM_CACHE_HASH }}',
    '      - name: Lint',
    '        run: npm run lint',
    '  browser-tests:',
    '    runs-on: self',
    '    steps:',
    '      - name: Install Chromium',
    '        run: |',
    '          bash scripts/ops/playwright-chromium.sh install',
    '          bash scripts/ops/playwright-chromium.sh probe',
    '      - name: Run browser suite',
    '        run: export GATETEST_REQUIRE_BROWSER=1 && node scripts/run-tests.js tests/mobile-clipped-text.test.js',
  ].join('\n');

  it('NEGATIVE CONTROL: clean sharded workflow passes with zero violations', () => {
    const res = auditWorkflowChromiumCache([{ path: 'ci-clean.yml', content: CLEAN_WORKFLOW }]);
    assert.equal(res.status, 'PASSED');
    assert.deepEqual(res.violations, []);
    assert.equal(res.checkedWorkflows, 1);
  });

  it('POSITIVE: flags Chromium actions/cache expression key, missing key pre-step, and restore-keys', () => {
    const broken = [
      'name: Broken cache',
      'jobs:',
      '  e2e:',
      '    steps:',
      '      - name: Chromium cache',
      '        uses: actions/cache@v4',
      '        with:',
      '          path: website/.pw',
      '          key: ${{ env.PW_CACHE_KEY }}',
      '          restore-keys: |',
      '            pw-chromium-',
    ].join('\n');
    const res = auditWorkflowChromiumCache([{ path: 'broken.yml', content: broken }]);
    assert.equal(res.status, 'BLOCKED');
    const codes = new Set(res.violations.map((v) => v.code));
    assert.ok(codes.has('broken-cache-expression-key'));
    assert.ok(codes.has('missing-chromium-key-prestep'));
    assert.ok(codes.has('chromium-cache-restore-keys'));
  });

  it('POSITIVE: flags unexpanded shell keys and unset env refs in actions/cache', () => {
    const broken = [
      'name: Shell cache key',
      'jobs:',
      '  lint:',
      '    steps:',
      '      - name: Bad shell key',
      '        uses: actions/cache@v4',
      '        with:',
      '          path: .npm',
      '          key: npm-$(git rev-parse HEAD)',
      '      - name: Unset env key',
      '        uses: actions/cache@v4',
      '        with:',
      '          path: .npm2',
      '          key: npm-${{ env.MISSING_HASH }}',
    ].join('\n');
    const res = auditWorkflowChromiumCache([{ path: 'shell-key.yml', content: broken }]);
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.violations.length, 2);
    assert.ok(res.violations.every((v) => v.code === 'broken-cache-expression-key'));
  });

  it('POSITIVE + CONTROL: flags unconditional Chromium install in non-browser job, allows if-guarded step', () => {
    const unconditional = [
      'name: Wasteful lint',
      'jobs:',
      '  lint:',
      '    steps:',
      '      - name: Install Chromium unconditionally',
      '        run: bash scripts/ops/playwright-chromium.sh install',
      '      - name: Lint',
      '        run: npm run lint',
    ].join('\n');
    const bad = auditWorkflowChromiumCache([{ path: 'wasteful.yml', content: unconditional }]);
    assert.equal(bad.status, 'BLOCKED');
    assert.equal(bad.violations[0].code, 'unconditional-chromium-in-non-browser-job');

    const guarded = unconditional.replace(
      '      - name: Install Chromium unconditionally',
      '      - name: Install Chromium when needed\n        if: needs.classify.outputs.chromium == \'true\'',
    );
    assert.deepEqual(auditWorkflowChromiumCache([{ path: 'guarded.yml', content: guarded }]).violations, []);
  });

  it('THREE-STATE HONESTY: empty input or unparseable workflow never fakes PASSED', () => {
    assert.equal(auditWorkflowChromiumCache([]).status, 'NOT CHECKED');
    assert.equal(auditWorkflowChromiumCache(null).status, 'NOT CHECKED');
    const mixed = auditWorkflowChromiumCache([
      { path: 'clean.yml', content: CLEAN_WORKFLOW },
      { path: 'bad-tabs.yml', content: 'jobs:\n\tlint:\n\t\tsteps: []\n' },
      { path: 'empty.yml', content: '' },
    ]);
    assert.equal(mixed.status, 'NOT CHECKED');
    assert.equal(mixed.checkedWorkflows, 1);
    assert.deepEqual(mixed.violations.map((v) => v.code), ['unparseable-workflow', 'unreadable-workflow']);
  });

  it('REAL REPO CHECK: ci.yml and publish.yml both pass after GT-1.5 cache removal; re-planting Chromium cache blocks', () => {
    const wfDir = path.join(ROOT, `.${'glue'}${'cron'}`, 'workflows');
    const ciContent = fs.readFileSync(path.join(wfDir, 'ci.yml'), 'utf8');
    const ciRes = auditWorkflowChromiumCache([{ path: 'ci.yml', content: ciContent }]);
    assert.equal(ciRes.status, 'PASSED');
    assert.deepEqual(ciRes.violations, []);
    const pubRes = auditWorkflowChromiumCache([{ path: 'publish.yml', content: fs.readFileSync(path.join(wfDir, 'publish.yml'), 'utf8') }]);
    assert.equal(pubRes.status, 'PASSED');
    assert.deepEqual(pubRes.violations, []);
    // Positive control: re-introducing the broken Chromium actions/cache step blocks ci.yml.
    const regressed = ciContent.replace(
      '      - name: Independent checks as concurrent lanes',
      '      - name: Chromium cache\n        uses: actions/cache@0057852bfaa89a56745cba8c7296529d2fc39830\n        with:\n          path: website/.pw\n          key: ${{ env.PW_CACHE_KEY }}\n\n      - name: Independent checks as concurrent lanes',
    );
    const badRes = auditWorkflowChromiumCache([{ path: 'ci.yml', content: regressed }]);
    assert.equal(badRes.status, 'BLOCKED');
    assert.ok(badRes.violations.some((v) => v.code === 'broken-cache-expression-key'));
  });
});
