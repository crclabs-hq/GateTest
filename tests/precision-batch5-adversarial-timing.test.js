'use strict';
// =============================================================================
// Every analysis added by precision batch 5 (#6980) stays linear on large
// adversarial input. Review a3e8a807 found one quadratic regex (two `\s*`
// meeting over blanked text: 455 ms -> 16.3 s on a 602 KB file); the fix
// audited every regex the PR added. Each case here is the input shape that
// would make a backtracking pattern quadratic, built at 75 KB and at 600 KB.
//
// Growth, not a wall clock (tests/helpers/bounded-work.js): the old form
// asserted "under 3000 ms" and went red whenever the runner was busy (PR 7751,
// box load 19). Eight times the input costs about eight times the time when
// the analysis is linear and about sixty-four times when it is quadratic; both
// sizes slow down together under load, so the ratio does not.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

const SIZE = 600 * 1024;
const SIZES = [SIZE / 8, SIZE];
// maxEscalation 4: the inputs are already ~MB strings, where allocator / GC noise of its own appears when the climb goes further.
const grows = (label, makeWork, sizes = SIZES) => assertNotSuperlinear(assert, label, makeWork, { sizes, maxEscalation: 4 });
// noLocalVarExport caches its answer on the repo object (repo._phpNoVarExport), so every timed call gets its own view;
// one shared object made every rep after the first a cache hit, which a fast runner timed at 0 ms ("too fast to time").
const freshRepo = (sources) => ({ texts: () => ({ sources, blind: false }) });

describe('batch 5 analyses on ~600 KB adversarial input', () => {
  it('console-intent: a one-string console call of 600 KB of spaces (the deprecation test)', async () => {
    const { deliberateConsoleReason } = require('../src/core/console-intent');
    const { maskSource } = require('../src/core/source-strip');
    await grows('one-string console call', (size) => {
      const src = `export function f() {\n  console.log("${' '.repeat(size)}x")\n}\n`;
      const raw = src.split('\n');
      const masked = maskSource(src, 'a.js').split('\n');
      return () => deliberateConsoleReason(raw, masked, 1, 2);
    });
  });

  it('console-intent: 600 KB of `opts.debug = ` writes and object keys checked for one flag', async () => {
    const { deliberateConsoleReason } = require('../src/core/console-intent');
    const { maskSource } = require('../src/core/source-strip');
    await grows('opts.debug writes', (size) => {
      let src = 'export function f(opts, x) {\n  if (opts.debug) console.log(x)\n}\n';
      while (src.length < size) src += 'const o = { debug: false, verbose:       0 }; o.debug = false;\n';
      const raw = src.split('\n');
      const masked = maskSource(src, 'a.js').split('\n');
      return () => deliberateConsoleReason(raw, masked, 1, 18);
    });
  });

  it('console flag callers: 4 000 guarded calls in a module-private function and 4 000 direct calls of it (rounds 2-4)', async () => {
    const CodeQualityModule = require('../src/modules/code-quality');
    const { GateTestConfig } = require('../src/core/config');
    const roots = [];
    const lastChecks = {};
    const makeWork = (calls) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-cq-'));
      roots.push(root);
      fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/a.js' }));
      fs.mkdirSync(path.join(root, 'src'));
      let a = 'function g(opts, x) {\n';
      for (let k = 0; k < calls; k++) a += `  if (opts.debug) console.log(x, ${k}); helper${k}(x);\n`;
      a += '}\n';
      for (let k = 0; k < calls; k++) a += `export const f${k} = (x) => g({ debug: false, n: [${k}, (1), {}] }, x);\n`;
      fs.writeFileSync(path.join(root, 'src', 'a.js'), a);
      return async () => {
        const checks = [];
        await new CodeQualityModule().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} }, new GateTestConfig(root));
        lastChecks.checks = checks;
      };
    };
    try {
      // maxEscalation 2: the climb doubles both sizes, and 16 000 calls (2 MB) is over the 1 MiB
      // scan ceiling (src/core/scan-limits.js), where the module reads nothing and the timing would
      // compare against an empty run. x2 tops out at 8 000 calls, 987 KB.
      await assertNotSuperlinear(assert, 'console flag callers', makeWork, { sizes: [500, 4000], maxEscalation: 2 });
      // Correctness is judged on one fixed input, run after the timing. The helper's last sample
      // is whichever size it ran last at whatever window it climbed to, which differs between runs
      // (the sweep failed here 2026-11-15: the climb reached x4, and the 2 MB run read nothing).
      await makeWork(4000)();
      const hit = lastChecks.checks.find((c) => !c.passed && /console\.log/.test(c.id) && c.meta.file === 'src/a.js');
      assert.strictEqual(hit && hit.meta.severity, 'warning'); // every call was read, and each leaves it off
    } finally {
      roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true }));
    }
  });

  it('vendored: a licence line of "Copyright" and 600 KB of spaces; a banner of spaces', async () => {
    const { vendoredBundle, _test } = require('../src/core/vendored');
    const roots = [];
    try {
      await grows('vendored licence and banner', (size) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-'));
        roots.push(root);
        fs.writeFileSync(path.join(root, 'LICENSE'), `Copyright ${' '.repeat(size / 10)}x\n`);
        return () => {
          vendoredBundle(root, 'js/turbo.js', `/*\nTurbo 7.2.5\nCopyright © 2023 37signals LLC\n${' '.repeat(size / 150)}*/\nx`);
          _test.holderOf(`Copyright ${' '.repeat(size)}`);
          _test.holderOf(`(c) ${' '.repeat(size)}|`, { inBanner: true });
          _test.parseBanner([`Turbo${' '.repeat(size)}7.2.5`]);
        };
      });
    } finally {
      roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true }));
    }
  });

  it('kotlin: a 600 KB line of lowercase words before an actual TODO', async () => {
    const { isUnsupportedFeatureTodo } = require('../src/core/language-idioms');
    await grows('kotlin TODO line', (size) => {
      const line = `${'internal '.repeat(size / 9)}actual fun f(): Int = TODO("only available for JVM")`;
      const m = /\bTODO\s*\([^)]*\)/.exec(line);
      return () => isUnsupportedFeatureTodo(line, [line], 0, m, line, 'm/web/src/a/S.kt', null);
    });
  });

  it('python: 600 KB of computed getattr lookups and class headers, read once per run', async () => {
    const { runLanguageChecks } = require('../src/core/universal-checker');
    const roots = [];
    try {
      await grows('python getattr and class headers', (size) => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-b5-timing-py-'));
        roots.push(root);
        let many = '';
        while (many.length < size) many += 'class K(Base, Mixin):\n    def go(self, part):\n        return getattr(self, "_" + part + "%s" % part)(part)\n';
        fs.writeFileSync(path.join(root, 'many.py'), many);
        fs.writeFileSync(path.join(root, 'ops.py'), 'class Ops:\n    def _get_func(self, func):\n        self.cursor.execute("SELECT %s()" % func)\n\n    def v(self):\n        return self._get_func("x")\n');
        return () => runLanguageChecks('python', root, { checks: [], addCheck(n, p, d = {}) { this.checks.push({ n, p, ...d }); } });
      });
    } finally {
      roots.forEach((r) => fs.rmSync(r, { recursive: true, force: true }));
    }
  });

  it('php: a 600 KB eval argument line', async () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    await grows('php eval line', (size) => {
      const line = `eval(var_export($v, true) . '${';'.repeat(size)}' . ${'('.repeat(size / 600)});`;
      return () => isVarExportRoundTrip(line, [line], 0, { index: 0 }, line, 'a.php', null);
    });
  });

  it('php: the repo-wide var_export declaration scan over 600 KB of `function /* x */ var_export /**/` noise (round 2)', async () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    await grows('php var_export declaration scan', (size) => {
      let big = '';
      while (big.length < size) big += 'function /* x */ /**/ /**/ var_export /**/ /**/ /**/ nope; # var_export\n';
      const sources = [{ rel: 'a.module', text: big.replace(/function/g, 'functio') }];
      const line = "eval(var_export($v, true).';');";
      // A fresh repo view per call: the scan caches its answer on the repo object, so a shared one times a cache hit.
      return () => isVarExportRoundTrip(line, [line], 0, { index: 0 }, line, 'a.php', freshRepo(sources));
    });
  });

  it('php: the whole-file comment strip over 600 KB of `function` + spaces, unclosed heredocs, quotes and `#` (round 3)', async () => {
    const { isVarExportRoundTrip } = require('../src/core/language-idioms');
    await grows('php whole-file comment strip', (size) => {
      let big = `function${' '.repeat(size / 4)}&${' '.repeat(size / 4)}var_expor\n`;
      while (big.length < size) big += "<<<EOT\n' # /* \" var_export <<<A\n";
      const sources = [{ rel: 'a.php', text: big }];
      const line = "eval(var_export($v, true).';');";
      return () => isVarExportRoundTrip(line, [line], 0, { index: 0 }, line, 'a.php', freshRepo(sources));
    });
  });
});
