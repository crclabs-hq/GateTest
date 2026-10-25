'use strict';
// =============================================================================
// Every analysis added by precision batch 5 (#6980) stays linear on large
// adversarial input. Review a3e8a807 found one quadratic regex (two `\s*`
// meeting over blanked text: 455 ms → 16.3 s on a 602 KB file); the fix
// audited every regex the PR added. Each case here is ~600 KB of the input
// shape that would make a backtracking pattern quadratic, with a bound far
// above the measured time (all measure well under 200 ms) and far below what
// a quadratic pass would need.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BOUND_MS = 3000;
const SIZE = 600 * 1024;
const time = (fn) => { const t = Date.now(); fn(); return Date.now() - t; };

describe('batch 5 analyses on ~600 KB adversarial input', () => {
  it('console-intent: a one-string console call of 600 KB of spaces (the deprecation test)', () => {
    const { deliberateConsoleReason } = require('../src/core/console-intent');
    const { maskSource } = require('../src/core/source-strip');
    const src = `export function f() {\n  console.log("${' '.repeat(SIZE)}x")\n}\n`;
    const raw = src.split('\n');
    const masked = maskSource(src, 'a.js').split('\n');
    const ms = time(() => deliberateConsoleReason(raw, masked, 1, 2));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });

  it('console-intent: 600 KB of `opts.debug = ` writes and object keys checked for one flag', () => {
    const { deliberateConsoleReason } = require('../src/core/console-intent');
    const { maskSource } = require('../src/core/source-strip');
    let src = 'export function f(opts, x) {\n  if (opts.debug) console.log(x)\n}\n';
    while (src.length < SIZE) src += 'const o = { debug: false, verbose:       0 }; o.debug = false;\n';
    const raw = src.split('\n');
    const masked = maskSource(src, 'a.js').split('\n');
    const ms = time(() => deliberateConsoleReason(raw, masked, 1, 18));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });

  it('console flag callers: 4 000 guarded calls in an exported function, 60 importing files (round 2)', async () => {
    const CodeQualityModule = require('../src/modules/code-quality');
    const { GateTestConfig } = require('../src/core/config');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-cq-'));
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/a.js' }));
      fs.mkdirSync(path.join(root, 'src'));
      let a = 'export function g(opts, x) {\n';
      for (let k = 0; k < 4000; k++) a += `  if (opts.debug) console.log(x, ${k}); helper${k}(x);\n`;
      fs.writeFileSync(path.join(root, 'src', 'a.js'), `${a}}\n`);
      for (let k = 0; k < 60; k++) fs.writeFileSync(path.join(root, 'src', `b${k}.js`), `import { g } from './a';\nexport const f${k} = (x) => g({ debug: false }, x);\n`.repeat(20));
      const t = Date.now();
      await new CodeQualityModule().run({ addCheck() {}, addInfo() {} }, new GateTestConfig(root));
      const ms = Date.now() - t;
      assert.ok(ms < BOUND_MS, `${ms} ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('console flag callers: ~600 KB of pages calling the exported function in markup and inline scripts (round 3)', async () => {
    const CodeQualityModule = require('../src/modules/code-quality');
    const { GateTestConfig } = require('../src/core/config');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-html-'));
    try {
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/a.js' }));
      fs.mkdirSync(path.join(root, 'src'));
      fs.mkdirSync(path.join(root, 'public'));
      fs.writeFileSync(path.join(root, 'src', 'a.js'), 'export function g(opts, x) {\n  if (opts.debug) console.log(x);\n}\n');
      let page = '';
      // Every markup call is one the reader must judge in full (all leave it
      // off), then 600 KB of unclosed brackets after an unclosed <script.
      while (page.length < SIZE / 2) page += '<p>g({ debug: false, n: [1, (2), {}] }, 1) and g() then g(0)</p>\n';
      page += '<script>\n' + 'g({ debug: 0 }, 1);\n'.repeat(15000) + '</script>\n<script' + ' ['.repeat(20000) + '\n';
      fs.writeFileSync(path.join(root, 'public', 'index.html'), page);
      const checks = [];
      const t = Date.now();
      await new CodeQualityModule().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
      const ms = Date.now() - t;
      assert.ok(ms < BOUND_MS, `${ms} ms`);
      const hit = checks.find((c) => !c.passed && /console\.log/.test(c.id) && c.meta.file === 'src/a.js');
      assert.strictEqual(hit && hit.meta.severity, 'warning'); // every call was read, and each leaves it off
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('vendored: a licence line of "Copyright" and 600 KB of spaces; a banner of spaces', () => {
    const { vendoredBundle, _test } = require('../src/core/vendored');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-'));
    try {
      fs.writeFileSync(path.join(root, 'LICENSE'), `Copyright ${' '.repeat(60 * 1024)}x\n`);
      const ms = time(() => {
        vendoredBundle(root, 'js/turbo.js', `/*\nTurbo 7.2.5\nCopyright © 2023 37signals LLC\n${' '.repeat(4000)}*/\nx`);
        _test.holderOf(`Copyright ${' '.repeat(SIZE)}`);
        _test.holderOf(`(c) ${' '.repeat(SIZE)}|`, { inBanner: true });
        _test.parseBanner([`Turbo${' '.repeat(SIZE)}7.2.5`]);
      });
      assert.ok(ms < BOUND_MS, `${ms} ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('kotlin: a 600 KB line of lowercase words before an actual TODO', () => {
    const { isUnsupportedFeatureTodo } = require('../src/core/language-idioms');
    const line = `${'internal '.repeat(SIZE / 9)}actual fun f(): Int = TODO("only available for JVM")`;
    const m = /\bTODO\s*\([^)]*\)/.exec(line);
    const ms = time(() => isUnsupportedFeatureTodo(line, [line], 0, m, line, 'm/web/src/a/S.kt', null));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });

  it('python: 600 KB of computed getattr lookups and class headers, read once per run', () => {
    const { runLanguageChecks } = require('../src/core/universal-checker');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-py-'));
    try {
      let many = '';
      while (many.length < SIZE) many += 'class K(Base, Mixin):\n    def go(self, part):\n        return getattr(self, "_" + part + "%s" % part)(part)\n';
      fs.writeFileSync(path.join(root, 'many.py'), many);
      fs.writeFileSync(path.join(root, 'ops.py'), 'class Ops:\n    def _get_func(self, func):\n        self.cursor.execute("SELECT %s()" % func)\n\n    def v(self):\n        return self._get_func("x")\n');
      const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ n, p, ...d }); } };
      const ms = time(() => runLanguageChecks('python', root, result));
      assert.ok(ms < BOUND_MS, `${ms} ms`);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('php: a 600 KB eval argument line', () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    const line = `eval(var_export($v, true) . '${';'.repeat(SIZE)}' . ${'('.repeat(1000)});`;
    const m = { index: 0 };
    const ms = time(() => isVarExportRoundTrip(line, [line], 0, m, line, 'a.php', null));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });

  it('php: the repo-wide var_export declaration scan over 600 KB of `function /* x */ var_export /**/` noise (round 2)', () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    let big = '';
    while (big.length < SIZE) big += 'function /* x */ /**/ /**/ var_export /**/ /**/ /**/ nope; # var_export\n';
    const repo = { texts: () => ({ sources: [{ rel: 'a.module', text: big.replace(/function/g, 'functio') }], blind: false }) };
    const line = "eval(var_export($v, true).';');";
    const ms = time(() => isVarExportRoundTrip(line, [line], 0, { index: 0 }, line, 'a.php', repo));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });

  it('php: the whole-file comment strip over 600 KB of `function` + spaces, unclosed heredocs, quotes and `#` (round 3)', () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    let big = `function${' '.repeat(SIZE / 4)}&${' '.repeat(SIZE / 4)}var_expor\n`;
    while (big.length < SIZE) big += "<<<EOT\n' # /* \" var_export <<<A\n";
    const repo = { texts: () => ({ sources: [{ rel: 'a.php', text: big }], blind: false }) };
    const line = "eval(var_export($v, true).';');";
    const ms = time(() => isVarExportRoundTrip(line, [line], 0, { index: 0 }, line, 'a.php', repo));
    assert.ok(ms < BOUND_MS, `${ms} ms`);
  });
});
