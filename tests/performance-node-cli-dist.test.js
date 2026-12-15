'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const PerformanceModule = require('../src/modules/performance');
const { isNodeCliOutputDir } = require('../src/core/bundle-size-check');
const { DEFAULT_CONFIG } = require('../src/core/config');

/**
 * Generates a deterministic, incompressible JS file whose gzipped size exceeds
 * the 200KB browser JS bundle budget (`maxBundleSizeJs`).
 */
function makeOversizedJsPayload(minGzipBytes = 220 * 1024) {
  let state = 0x12345678;
  const rawBytes = Buffer.alloc(Math.ceil(minGzipBytes * 1.15));
  for (let i = 0; i < rawBytes.length; i += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    rawBytes.writeUInt32LE(state >>> 0, i);
  }
  const js = `#!/usr/bin/env node\nmodule.exports = "${rawBytes.toString('base64')}";\n`;
  assert.ok(
    zlib.gzipSync(Buffer.from(js)).length > DEFAULT_CONFIG.thresholds.maxBundleSizeJs,
    'test fixture must exceed the 200KB gzipped JS budget',
  );
  return js;
}

const OVERSIZED_JS = makeOversizedJsPayload();

function withTempProject(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-cli-dist-'));
  try {
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(root, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content);
    }
    return fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function runBundleCheck(root) {
  const mod = new PerformanceModule();
  const checks = [];
  const result = {
    addCheck(name, passed, details = {}) {
      checks.push({ name, passed, ...details });
    },
  };
  mod._checkBundleSize(root, DEFAULT_CONFIG.thresholds, {}, result);
  return checks;
}

describe('PerformanceModule — Node.js CLI dist/ bundle budget control pairs', () => {
  // ── Positive controls: real browser bundles MUST still fail perf:bundle-js ──

  it('POSITIVE: dist/index.html + oversized dist/app.js fails perf:bundle-js', () => {
    const checks = withTempProject({
      'dist/index.html': '<!doctype html><html><body><script src="app.js"></script></body></html>',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);

    const jsCheck = checks.find((c) => c.name === 'perf:bundle-js');
    assert.ok(jsCheck, 'expected perf:bundle-js check to be recorded');
    assert.equal(jsCheck.passed, false);
    assert.match(jsCheck.message, /JavaScript bundle exceeds budget/);
  });

  it('POSITIVE: oversized dist/app.js with no package.json bin targeting dist/ fails perf:bundle-js', () => {
    const checksNoBin = withTempProject({
      'package.json': JSON.stringify({ name: 'web-app', version: '1.0.0' }),
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);

    const jsCheckNoBin = checksNoBin.find((c) => c.name === 'perf:bundle-js');
    assert.ok(jsCheckNoBin, 'expected perf:bundle-js check when package.json has no bin');
    assert.equal(jsCheckNoBin.passed, false);

    const checksOtherBin = withTempProject({
      'package.json': JSON.stringify({ name: 'web-app', bin: { helper: './scripts/helper.js' } }),
      'scripts/helper.js': '#!/usr/bin/env node\n',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);

    const jsCheckOtherBin = checksOtherBin.find((c) => c.name === 'perf:bundle-js');
    assert.ok(jsCheckOtherBin, 'expected perf:bundle-js check when bin points outside dist/');
    assert.equal(jsCheckOtherBin.passed, false);
  });

  // ── Negative controls: pure Node.js CLI dist/ MUST pass cleanly ──

  it('NEGATIVE: package.json object bin targeting ./dist/cli.js with zero HTML/CSS passes without perf:bundle-js failure', () => {
    const checks = withTempProject({
      'package.json': JSON.stringify({
        name: 'mycli',
        version: '1.0.0',
        bin: { mycli: './dist/cli.js' },
      }),
      'dist/cli.js': OVERSIZED_JS,
    }, runBundleCheck);

    const bundleSize = checks.find((c) => c.name === 'perf:bundle-size');
    assert.ok(bundleSize, 'expected perf:bundle-size passing check');
    assert.equal(bundleSize.passed, true);
    assert.equal(
      bundleSize.message,
      'Build output in dist/ is a Node.js CLI package (package.json bin target) — browser JS bundle budget does not apply',
    );
    assert.equal(checks.find((c) => c.name === 'perf:bundle-js'), undefined);
  });

  it('NEGATIVE: package.json string bin targeting dist/bin/cli.js with zero HTML/CSS passes cleanly', () => {
    const checks = withTempProject({
      'package.json': JSON.stringify({
        name: 'mycli',
        version: '1.0.0',
        bin: 'dist/bin/cli.js',
      }),
      'dist/bin/cli.js': OVERSIZED_JS,
    }, runBundleCheck);

    const bundleSize = checks.find((c) => c.name === 'perf:bundle-size');
    assert.ok(bundleSize, 'expected perf:bundle-size passing check');
    assert.equal(bundleSize.passed, true);
    assert.match(bundleSize.message, /Build output in dist\/ is a Node\.js CLI package/);
    assert.equal(checks.find((c) => c.name === 'perf:bundle-js'), undefined);
  });

  // ── Mixed/hybrid & fail-closed controls: MUST STILL fail perf:bundle-js ──

  it('MIXED/HYBRID: package.json bin targeting ./dist/cli.js WITH dist/index.html still fails perf:bundle-js', () => {
    const checks = withTempProject({
      'package.json': JSON.stringify({
        name: 'hybrid-app',
        version: '1.0.0',
        bin: './dist/cli.js',
      }),
      'dist/cli.js': '#!/usr/bin/env node\nconsole.log("cli");\n',
      'dist/index.html': '<!doctype html><html><body></body></html>',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);

    const jsCheck = checks.find((c) => c.name === 'perf:bundle-js');
    assert.ok(jsCheck, 'expected perf:bundle-js failure for hybrid CLI + HTML dist/');
    assert.equal(jsCheck.passed, false);
  });

  it('MIXED/HYBRID: nested HTML or CSS inside dist/ still fails perf:bundle-js', () => {
    const checksNestedHtml = withTempProject({
      'package.json': JSON.stringify({ name: 'hybrid-nested', bin: { cli: './dist/cli.js' } }),
      'dist/cli.js': OVERSIZED_JS,
      'dist/ui/page.html': '<html></html>',
    }, runBundleCheck);

    assert.equal(checksNestedHtml.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const checksCss = withTempProject({
      'package.json': JSON.stringify({ name: 'hybrid-css', bin: { cli: './dist/cli.js' } }),
      'dist/cli.js': OVERSIZED_JS,
      'dist/assets/app.css': 'body { color: #000; }',
    }, runBundleCheck);

    assert.equal(checksCss.find((c) => c.name === 'perf:bundle-js')?.passed, false);
  });

  it('STRICT FAIL-CLOSED: path traversal, prefix collision, missing bin file, and invalid package.json still fail perf:bundle-js', () => {
    const traversal = withTempProject({
      'package.json': JSON.stringify({ name: 'trav', bin: './dist/../src/cli.js' }),
      'src/cli.js': '#!/usr/bin/env node\n',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);
    assert.equal(traversal.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const prefixCollision = withTempProject({
      'package.json': JSON.stringify({ name: 'prefix', bin: './dist-cli/cli.js' }),
      'dist-cli/cli.js': '#!/usr/bin/env node\n',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);
    assert.equal(prefixCollision.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const missingTarget = withTempProject({
      'package.json': JSON.stringify({ name: 'missing', bin: './dist/missing.js' }),
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);
    assert.equal(missingTarget.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const badJson = withTempProject({
      'package.json': '{ not valid json',
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);
    assert.equal(badJson.find((c) => c.name === 'perf:bundle-js')?.passed, false);
  });

  it('STRICT FAIL-CLOSED: symlink escapes on bin target or parent dir fail perf:bundle-js', () => {
    const symlinkBinFile = withTempProject({
      'package.json': JSON.stringify({ name: 'sym-bin', bin: './dist/cli.js' }),
      'src/cli.js': '#!/usr/bin/env node\nconsole.log("outside");\n',
      'dist/app.js': OVERSIZED_JS,
    }, (root) => {
      fs.symlinkSync(path.join(root, 'src', 'cli.js'), path.join(root, 'dist', 'cli.js'));
      return runBundleCheck(root);
    });
    assert.equal(symlinkBinFile.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const symlinkParentDir = withTempProject({
      'package.json': JSON.stringify({ name: 'sym-parent', bin: './dist/sub/cli.js' }),
      'scripts/cli.js': '#!/usr/bin/env node\nconsole.log("outside-dir");\n',
      'dist/app.js': OVERSIZED_JS,
    }, (root) => {
      fs.symlinkSync(path.join(root, 'scripts'), path.join(root, 'dist', 'sub'));
      return runBundleCheck(root);
    });
    assert.equal(symlinkParentDir.find((c) => c.name === 'perf:bundle-js')?.passed, false);
  });

  it('STRICT FAIL-CLOSED: symlinked subdirectory inside dist/ containing HTML or CSS fails perf:bundle-js', () => {
    const symlinkHtmlDir = withTempProject({
      'package.json': JSON.stringify({ name: 'sym-html-dir', bin: './dist/cli.js' }),
      'dist/cli.js': OVERSIZED_JS,
      'ui/index.html': '<!doctype html><html><body></body></html>',
    }, (root) => {
      fs.symlinkSync(path.join(root, 'ui'), path.join(root, 'dist', 'ui'));
      return runBundleCheck(root);
    });
    assert.equal(symlinkHtmlDir.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    const symlinkCssDir = withTempProject({
      'package.json': JSON.stringify({ name: 'sym-css-dir', bin: './dist/cli.js' }),
      'dist/cli.js': OVERSIZED_JS,
      'styles/app.css': 'body { color: #000; }',
    }, (root) => {
      fs.symlinkSync(path.join(root, 'styles'), path.join(root, 'dist', 'styles'));
      return runBundleCheck(root);
    });
    assert.equal(symlinkCssDir.find((c) => c.name === 'perf:bundle-js')?.passed, false);
  });

  it('STRICT FAIL-CLOSED: empty bin variants, missing package.json, and invalid helper args fail closed', () => {
    for (const binValue of ['', {}, [], { cli: '' }]) {
      const checks = withTempProject({
        'package.json': JSON.stringify({ name: 'empty-bin', bin: binValue }),
        'dist/app.js': OVERSIZED_JS,
      }, runBundleCheck);
      assert.equal(
        checks.find((c) => c.name === 'perf:bundle-js')?.passed,
        false,
        `expected perf:bundle-js failure for bin=${JSON.stringify(binValue)}`,
      );
    }

    const noPkgJson = withTempProject({
      'dist/app.js': OVERSIZED_JS,
    }, runBundleCheck);
    assert.equal(noPkgJson.find((c) => c.name === 'perf:bundle-js')?.passed, false);

    assert.equal(isNodeCliOutputDir(null, 'dist', '/tmp/dist', [], []), false);
    assert.equal(isNodeCliOutputDir('/tmp', '', '/tmp/dist', [], []), false);
    assert.equal(isNodeCliOutputDir('/tmp', 'dist', null, [], []), false);
  });
});
