'use strict';
// =============================================================================
// CODE QUALITY — deliberate console output is a warning, not a leftover
// =============================================================================
// "No console.log in library code" is about debugging left behind. Five
// blocking findings on the real-world corpus (verdicts on main a4056b18,
// 2026-10-24) were output the author meant a user to see:
//
//   hono  src/middleware/language/language.ts:247-248
//           if (options.debug) { console.log(`Language detected …`) }
//   hono  src/helper/dev/index.ts:66-71
//           if (!opts?.verbose) { return }  …  console.log(`… ${name}`)
//   hono  src/middleware/cache/index.ts:86-92
//           else if (onCacheNotAvailable) { onCacheNotAvailable(reason) }
//           else { console.log(reason) }
//   rails actioncable/app/javascript/action_cable/index_with_name_deprecation.js:2
//         (and its rollup output app/assets/javascripts/action_cable.js:495)
//           console.log("DEPRECATION: action_cable.js has been renamed …")
//
// Each is read from structure (src/core/console-intent.js) and drops to a
// WARNING — still reported, as the existing `verbose`-on-the-line rule does.
// The positive controls are the half that matters: the same shapes with the
// guard negated, widened, misplaced or doing more, and hono's real
// src/jsx/streaming.ts:186 leftover, all stay blocking errors.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');

const PKG = JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/index.js' });

/** { line: severity } for console findings in src/a.js of a published package. */
async function consoleSeverities(source) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-clog-deliberate-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), PKG);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), source);
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} };
    await new CodeQualityModule().run(result, new GateTestConfig(root));
    const out = {};
    for (const c of checks) {
      if (c.passed || !/console\.log/.test(c.id)) continue;
      out[c.meta.line] = c.meta.severity || 'error';
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('console — opt-in diagnostics behind a debug/verbose flag', () => {
  it('warning: hono language.ts — inside `if (options.debug) { … }`', async () => {
    const src = 'export function detect(options, name, lang) {\n  if (options.debug) {\n    console.log(`Language detected from ${name}: ${lang}`)\n  }\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'warning' });
  });

  it('warning: braceless `if (this.isDebug && ready) console.log(x)`', async () => {
    assert.deepStrictEqual(await consoleSeverities('export function f(ready, x) {\n  if (this.isDebug && ready) console.log(x)\n}\n'), { 2: 'warning' });
  });

  it('warning: hono dev/index.ts — after `if (!opts?.verbose) { return }`; the line BEFORE the guard stays an error', async () => {
    const src = [
      'export const showRoutes = (routes, opts) => {',
      '  routes.forEach((data) => {',
      '    console.log(`${data.method} ${data.path}`)',
      '    if (!opts?.verbose) {',
      '      return',
      '    }',
      '    data.routes.forEach(({ name }) => {',
      '      console.log(`   ${name}`)',
      '    })',
      '  })',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'error', 8: 'warning' });
  });

  it('POSITIVE CONTROL: a negated flag, an `||`, a comparison and a non-flag name stay errors', async () => {
    const src = [
      'export function f(options, force, x) {',
      '  if (!options.debug) { console.log(x) }',
      '  if (options.debug || force) console.log(x)',
      '  if (options.debug === false) console.log(x)',
      '  if (options.debugLevel) console.log(x)',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error', 3: 'error', 4: 'error', 5: 'error' });
  });

  it('POSITIVE CONTROL: a flag the file switches on itself is debugging left on — stays an error', async () => {
    const cases = [
      'const DEBUG = true\nexport function f(x) {\n  if (DEBUG) console.log(x)\n}\n',
      'const defaults = { debug: true }\nexport function f(x) {\n  if (defaults.debug) console.log(x)\n}\n',
      'export class A {\n  constructor() { this.debugMode = true }\n  f(x) { if (this.debugMode) { console.log(x) } }\n}\n',
      'export function f(opts, x) {\n  const verbose = opts.verbose ?? true\n  if (!verbose) return\n  console.log(x)\n}\n',
    ];
    const lines = [3, 3, 3, 4];
    for (let k = 0; k < cases.length; k++) {
      assert.deepStrictEqual(await consoleSeverities(cases[k]), { [lines[k]]: 'error' }, cases[k]);
    }
  });

  it('POSITIVE CONTROL: the else of a debug guard stays an error', async () => {
    assert.deepStrictEqual(await consoleSeverities('export function f(o, x) {\n  if (o.debug) { trace(x) } else {\n    console.log(x)\n  }\n}\n'), { 3: 'error' });
  });

  it('POSITIVE CONTROL: an early-return guard that does more than return, or sits in a nested branch, is no guard', async () => {
    const more = 'export function f(o, x) {\n  if (!o.verbose) { cleanup(); return }\n  console.log(x)\n}\n';
    const nested = 'export function f(o, x, y) {\n  if (y) { if (!o.verbose) return }\n  console.log(x)\n}\n';
    assert.deepStrictEqual(await consoleSeverities(more), { 3: 'error' });
    assert.deepStrictEqual(await consoleSeverities(nested), { 3: 'error' });
  });

  it('POSITIVE CONTROL: a hoisted function declaration after the guard can run before it — stays an error', async () => {
    const src = 'export function outer(opts, x) {\n  dump()\n  if (!opts.verbose) return\n  function dump() {\n    console.log(x)\n  }\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src), { 5: 'error' });
  });

  it('POSITIVE CONTROL: hono streaming.ts:186 — console.log(err) in a runtime .catch stays an error', async () => {
    const src = "export function render(p, onError) {\n  return p.catch((err) => {\n    console.log(err)\n    onError(err)\n    return ''\n  })\n}\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'error' });
  });
});

describe('console — the default branch of a replaceable reporter', () => {
  it('warning: hono cache/index.ts — `else if (fn) { fn(reason) } else { console.log(reason) }`', async () => {
    const src = [
      'const report = (onCacheNotAvailable, reason) => {',
      '  if (onCacheNotAvailable === false) {',
      '    // suppress log',
      '  } else if (onCacheNotAvailable) {',
      '    onCacheNotAvailable(reason)',
      '  } else {',
      '    console.log(reason)',
      '  }',
      '}',
      'export { report }',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 7: 'warning' });
  });

  it('POSITIVE CONTROL: different arguments, an extra statement, or a different callee stay errors', async () => {
    const diffArgs = 'export function r(cb, reason, extra) {\n  if (cb) { cb(reason) } else {\n    console.log(reason, extra)\n  }\n}\n';
    const extra = 'export function r(cb, reason) {\n  if (cb) { cb(reason) } else {\n    save(reason)\n    console.log(reason)\n  }\n}\n';
    const other = 'export function r(cb, reason) {\n  if (cb) { notify(reason) } else {\n    console.log(reason)\n  }\n}\n';
    assert.deepStrictEqual(await consoleSeverities(diffArgs), { 3: 'error' });
    assert.deepStrictEqual(await consoleSeverities(extra), { 4: 'error' });
    assert.deepStrictEqual(await consoleSeverities(other), { 3: 'error' });
  });
});

describe('console — a one-string deprecation notice', () => {
  it('warning: rails index_with_name_deprecation.js:2 and `[DEPRECATED]` / `Deprecated -` forms', async () => {
    const src = [
      'export * from "./index"',
      'console.log("DEPRECATION: action_cable.js has been renamed to actioncable.js – please update your reference before Rails 8")',
      "console.log('[DEPRECATED] use connect() instead')",
      'console.log(`Deprecated - pass options as an object`)',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'warning', 3: 'warning', 4: 'warning' });
  });

  it('POSITIVE CONTROL: a second argument, concatenation, a template hole, or no marker stay errors', async () => {
    const src = [
      'export function f(name, x) {',
      '  console.log("DEPRECATION:", x)',
      '  console.log("DEPRECATION: " + name)',
      '  console.log(`DEPRECATION: ${name} is renamed`)',
      '  console.log("Deprecation check passed")',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error', 3: 'error', 4: 'error', 5: 'error' });
  });
});
