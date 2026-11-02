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
// WARNING — still reported.
// The positive controls are the half that matters: the same shapes with the
// guard negated, widened, misplaced or doing more, and hono's real
// src/jsx/streaming.ts:186 leftover, all stay blocking errors.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CodeQualityModule = require('../src/modules/code-quality');
const { GateTestConfig } = require('../src/core/config');

const PKG = JSON.stringify({ name: 'lib', version: '1.0.0', main: 'src/index.js' });

/** { line: severity } for console findings in src/a.js of a published package (plus any `extra` files). */
async function consoleSeverities(source, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-clog-deliberate-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), PKG);
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'a.js'), source);
    for (const [rel, body] of Object.entries(extra)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); }, addInfo() {} };
    await new CodeQualityModule().run(result, new GateTestConfig(root));
    const out = {};
    for (const c of checks) {
      if (c.passed || !/console\.log/.test(c.id) || c.meta.file !== 'src/a.js') continue;
      out[c.meta.line] = c.meta.severity || 'error';
    }
    return out;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('console — opt-in diagnostics behind a debug/verbose flag', () => {
  // Round 4 decision: only a function whose every caller is a direct call in
  // its own module can have a parameter flag proven off. Each warning below
  // is such a function; the exported form of the same code is an error.
  it('warning: inside `if (options.debug) { … }` of a module-private function its callers leave off; the exported form is an error', async () => {
    const body = 'function detect(options, name, lang) {\n  if (options.debug) {\n    console.log(`Language detected from ${name}: ${lang}`)\n  }\n}\n';
    assert.deepStrictEqual(await consoleSeverities(`${body}export const run = (n, l) => detect({}, n, l);\n`), { 3: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(`export ${body}`), { 3: 'error' });
  });

  it('warning: braceless `if (opts.isDebug && ready) console.log(x)` on a parameter', async () => {
    assert.deepStrictEqual(await consoleSeverities('function f(opts, ready, x) {\n  if (opts.isDebug && ready) console.log(x)\n}\nexport const run = (x) => f({ isDebug: false }, true, x);\n'), { 2: 'warning' });
  });

  it('warning: `opts.verbose && console.log(x)` on a parameter; POSITIVE CONTROL: the same on a module-level `verbose`', async () => {
    assert.deepStrictEqual(await consoleSeverities('function f(opts, x) {\n  opts.verbose && console.log(x)\n}\nexport const run = (x) => f({}, x);\n'), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('let verbose = load()\nexport function f(x) {\n  verbose && console.log(x)\n}\n'), { 3: 'error' });
  });

  it('warning: TypeScript return types between the parameters and the body (hono `(c, options): string => {`)', async () => {
    assert.deepStrictEqual(await consoleSeverities('const detect = (c: Context, options: Opts): string => {\n  if (options.debug) {\n    console.log(c)\n  }\n  return c\n}\nexport const run = (c) => detect(c, { debug: false });\n'), { 3: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('function f(opts: Opts, x: number): Promise<void> {\n  if (opts.verbose) console.log(x)\n}\nexport const run = (x) => f({}, x);\n'), { 2: 'warning' });
  });

  it('warning: a flag destructured from a parameter, in the signature or at the top of the body', async () => {
    assert.deepStrictEqual(await consoleSeverities('function f(x, { debug }) {\n  if (debug) console.log(x)\n}\nexport const run = (x) => f(x, {});\n'), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('function f(x, opts) {\n  const { verbose } = opts\n  if (verbose) console.log(x)\n}\nexport const run = (x) => f(x, { verbose: false });\n'), { 3: 'warning' });
  });

  it('after `if (!opts?.verbose) { return }` of a module-private function: a warning; hono dev/index.ts exports it, so there it is an error (round 4)', async () => {
    const src = [
      'const showRoutes = (routes, opts) => {',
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
      'export const show = (routes) => showRoutes(routes);',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'error', 8: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(`export ${src.replace('export const show = (routes) => showRoutes(routes);\n', '')}`), { 3: 'error', 8: 'error' });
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

// Review of #6980 (comment a3e8a807): the "never switched on" proof read one
// file and two write forms. A flag now counts only when its ROOT is a
// parameter (or destructured from one) or process.env, and no write of any
// form turns it on. Each reviewer fixture blocked on 8f88de4f and was a
// warning on 701c6d14; each must stay an error.
describe('console — the flag must be the caller\'s switch (review of #6980)', () => {
  it('c1: a flag imported from another module (`export const DEBUG = true` there)', async () => {
    const src = "import { DEBUG } from './config';\nexport function charge(card) {\n  if (DEBUG) console.log('charging', card.number, card.cvv);\n  return card;\n}\n";
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/config.js': 'export const DEBUG = true;\n' }), { 3: 'error' });
  });

  it('c2: a module-level flag computed `|| true`', async () => {
    const src = "const debug = process.env.NODE_ENV !== 'production' || true;\nexport function charge(card) {\n  if (debug) { console.log('charging', card); }\n  return card;\n}\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'error' });
  });

  it('c3: an options object assembled with Object.assign from a required defaults module', async () => {
    const src = "const defaults = require('./defaults');\nmodule.exports = function charge(card, opts) {\n  const options = Object.assign({}, defaults, opts);\n  if (options.debug) console.log('charging', card);\n  return card;\n};\n";
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/defaults.js': 'module.exports = { debug: true };\n' }), { 4: 'error' });
  });

  it('c4: a bracket write `options[\'debug\'] = true`', async () => {
    const src = "const options = {};\noptions['debug'] = true;\nmodule.exports = function charge(card) {\n  if (options.debug) console.log('charging', card);\n  return card;\n};\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 4: 'error' });
  });

  it('c4b: a bracket write on a PARAMETER flag still turns it on', async () => {
    const src = "module.exports = function charge(card, options) {\n  options['debug'] = true;\n  if (options.debug) console.log('charging', card);\n  return card;\n};\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'error' });
  });

  it('c5: a destructured parameter defaulting to a truthy value', async () => {
    const src = "module.exports = function charge(card, { verbose = !false } = {}) {\n  if (verbose) console.log('charging', card);\n  return card;\n};\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error' });
  });

  it('c8: a module flag switched on by `debug = !!1`', async () => {
    const src = "let debug = false;\nfunction enable() { debug = !!1; }\nenable();\nmodule.exports = function charge(card) {\n  if (debug) console.log('charging', card);\n  return card;\n};\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 5: 'error' });
  });

  it('a `this.` flag, a parameter rebound in the function, Object.assign into the parameter', async () => {
    assert.deepStrictEqual(await consoleSeverities('export class A {\n  f(x) { if (this.isDebug) console.log(x) }\n}\n'), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities('export function f(x, opts) {\n  opts = opts || { debug: true }\n  if (opts.debug) console.log(x)\n}\n'), { 3: 'error' });
    assert.deepStrictEqual(await consoleSeverities('export function f(x, opts) {\n  Object.assign(opts, load())\n  if (opts.debug) console.log(x)\n}\n'), { 3: 'error' });
  });

  it('an early-return guard on an imported flag is no guard', async () => {
    const src = "import { VERBOSE } from './config';\nexport function f(x) {\n  if (!VERBOSE) return\n  console.log(x)\n}\n";
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/config.js': 'export const VERBOSE = true;\n' }), { 4: 'error' });
  });

  it('still a warning: a module-private falsy-literal default passed by the only caller', async () => {
    const src = 'const DEFAULT_OPTIONS = { debug: false }\nconst detect = (c, options) => {\n  if (options.debug) {\n    console.log(c)\n  }\n}\nexport const run = (c) => detect(c, DEFAULT_OPTIONS);\n';
    assert.deepStrictEqual(await consoleSeverities(src), { 4: 'warning' });
  });
});

// Review of #6980 round 2 (comment 49ad9017): a parameter is the CALLER's
// switch only if every caller the repo can show leaves it off.
describe('console — the callers of a parameter flag must leave it off (review of #6980, round 2)', () => {
  it('c9: the file\'s own caller passes `true`', async () => {
    const src = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number, card.cvv);\n  return card;\n}\nmodule.exports = function pay(card) { return charge(card, true); };\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error' });
  });

  it('c11: the caller passes `{ ...defaults, debug: !0 }`', async () => {
    const src = "function charge(card, opts) {\n  if (opts.debug) console.log('charging', card.number);\n  return card;\n}\nmodule.exports = (card) => charge(card, { ...defaults, debug: !0 });\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error' });
  });

  it('a caller passing a computed value, a reference handed elsewhere, a let-bound function', async () => {
    const computed = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nexport function pay(card) { return charge(card, isDev()); }\n";
    const reference = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nexport const all = (cards) => cards.map(charge);\n";
    const letBound = "let charge = function (card, debug) {\n  if (debug) console.log(card);\n};\nexport { charge };\n";
    assert.deepStrictEqual(await consoleSeverities(computed), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(reference), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(letBound), { 2: 'error' });
  });

  it('a pass-through of the caller\'s own parameter inherits that parameter\'s proof', async () => {
    const off = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nfunction pay(card, debug) { return charge(card, debug); }\nexport const run = (card) => pay(card);\n";
    const exportedPay = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nexport function pay(card, debug) { return charge(card, debug); }\n";
    assert.deepStrictEqual(await consoleSeverities(exportedPay), { 2: 'error' });
    const on = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nfunction pay(card, debug) { return charge(card, debug); }\nexport const run = (card) => pay(card, 1);\n";
    assert.deepStrictEqual(await consoleSeverities(off), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(on), { 2: 'error' });
  });

  it('c17: an exported function called with `true` from another file; an exported function is never proven, whatever the repo shows (round 4)', async () => {
    const src = 'export function charge(card, debug) {\n  if (debug) console.log(card);\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { charge } from './a';\nexport const go = (c) => charge(c, true);\n" }), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { charge } from './a';\nexport const go = (c) => charge(c, false);\n" }), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error' });
  });

  it('c10: a committed .env that sets the process.env flag', async () => {
    const src = 'export function charge(card) {\n  if (process.env.DEBUG) console.log(card.number);\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src, { '.env': 'DEBUG=1\n' }), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { '.env.example': 'DEBUG=\n' }), { 2: 'warning' });
  });

  it('hono language.ts — an options object assembled from a falsy default and the EXPORTED caller\'s parameter: an error since round 4', async () => {
    const src = [
      'export const DEFAULT_OPTIONS = { order: ["q"], debug: false }',
      'const detectLanguage = (c, options) => {',
      '  if (options.debug) {',
      '    console.log(c)',
      '  }',
      '}',
      'export const languageDetector = (userOptions) => {',
      '  const options = { ...DEFAULT_OPTIONS, ...userOptions, cookieOptions: { ...userOptions.cookieOptions } }',
      '  return async function languageDetector(ctx, next) {',
      '    detectLanguage(ctx, options)',
      '    await next()',
      '  }',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await consoleSeverities(src), { 4: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src.replace('debug: false', 'debug: true')), { 4: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { DEFAULT_OPTIONS } from './a';\nDEFAULT_OPTIONS.debug = true;\n" }), { 4: 'error' });
  });
});

// Review of #6980 rounds 3–4 (comments 3ab0b21d, 80ed2a69). Each round found
// another way to call an exported function. Decision: an exported (or
// otherwise reachable-by-reference) function's parameter is never proven.
describe('console — a parameter flag is proven only for a module-private function called directly (review of #6980, round 4)', () => {
  const SRC = "export function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";

  it('c18, c25–c28 and markup: every way another file calls the export, with `true` — all errors', async () => {
    const cases = {
      'public/index.html': "<script type=\"module\">import { charge } from '../src/a.js'; charge({ number: 1 }, true);</script>\n", // c18
      'src/c25.js': "import * as lib from './a';\nlib.charge({ number: 1 }, true);\n", // c25
      'src/c26.js': "const lib = require('./a');\nlib.charge({ number: 1 }, true);\n", // c26
      'public/c27.html': '<button onclick="window.lib.charge({number: 1}, true)">Pay</button>\n', // c27
      'src/c28.js': "import { charge as pay } from './a';\npay({ number: 1 }, true);\n", // c28
      'src/C.vue': '<template><button @click="charge(card, true)">pay</button></template>\n',
      'docs/use.md': '```js\ncharge(card, true)\n```\n',
    };
    for (const [rel, body] of Object.entries(cases)) {
      assert.deepStrictEqual(await consoleSeverities(SRC, { [rel]: body }), { 2: 'error' }, rel);
    }
  });

  it('c9: the module-private function\'s own caller passes `true`; with `false` it is a warning', async () => {
    const priv = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";
    assert.deepStrictEqual(await consoleSeverities(`${priv}export const pay = (card) => charge(card, true);\n`), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(`${priv}export const pay = (card) => charge(card, false);\n`), { 2: 'warning' });
  });

  it('every export form, an object it is put on, a reference handed on — all errors', async () => {
    const priv = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";
    for (const tail of [
      'export { charge };\n',
      'export { charge as pay };\n',
      'export default charge;\n',
      'module.exports = charge;\n',
      'module.exports = { charge };\n',
      'exports.pay = charge;\n',
      'const lib = { charge };\nexport default lib;\n',
      'export const lib = {};\nlib.charge = charge;\n',
      'window.charge = charge;\nexport {};\n',
      'globalThis.charge = charge;\nexport {};\n',
      'export const all = (cards) => cards.map(charge);\n',
      'const pay = charge;\nexport { pay };\n',
    ]) {
      assert.deepStrictEqual(await consoleSeverities(priv + tail), { 2: 'error' }, tail);
    }
  });

  it('a classic script\'s top-level function is a global any page can call — an error; the same function nested, or in a module, is a warning', async () => {
    const fn = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n}\ncharge({ number: 1 });\n";
    assert.deepStrictEqual(await consoleSeverities(fn), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(`${fn}export {};\n`), { 2: 'warning' });
    const nested = "(function () {\n  function charge(card, debug) {\n    if (debug) console.log('charging', card.number);\n  }\n  charge({ number: 1 });\n})();\n";
    assert.deepStrictEqual(await consoleSeverities(nested), { 3: 'warning' });
  });

  it('an options const: exported, or handed bare to another call, is an error; module-private and passed only to the judged call, a warning', async () => {
    const body = 'function charge(card, opts) {\n  if (opts.debug) console.log(card);\n}\n';
    assert.deepStrictEqual(await consoleSeverities(`const DEFAULTS = { debug: false };\n${body}export const pay = (card) => charge(card, DEFAULTS);\n`), { 3: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(`export const DEFAULTS = { debug: false };\n${body}export const pay = (card) => charge(card, DEFAULTS);\n`), { 3: 'error' });
    assert.deepStrictEqual(await consoleSeverities(`const DEFAULTS = { debug: false };\nexport { DEFAULTS };\n${body}export const pay = (card) => charge(card, DEFAULTS);\n`), { 4: 'error' });
    assert.deepStrictEqual(await consoleSeverities(`const DEFAULTS = { debug: false };\nconfigure(DEFAULTS);\n${body}export const pay = (card) => charge(card, DEFAULTS);\n`), { 4: 'error' });
  });
});

describe('console-intent — linear on large and deeply nested files (review of #6980)', () => {
  const { deliberateConsoleReason } = require('../src/core/console-intent');
  const { maskSource } = require('../src/core/source-strip');
  // The input is built outside the clock; the thunk does only the measured scan.
  const scan = (src) => {
    const raw = src.split('\n');
    const masked = maskSource(src, 'a.js').split('\n');
    return () => { raw.forEach((l, i) => { const k = l.indexOf('console.log'); if (k >= 0) deliberateConsoleReason(raw, masked, i, k); }); };
  };
  // Growth, not a wall clock (PR 7751 failed on a loaded runner): 8x the input costs ~8x the
  // time when the scan is linear and ~64x under the quadratic / exponential bugs named below.
  const SIZES = [250, 2000];

  it('a 600 KB block with one call (16 s before the fix) grows linearly with the block', async () => {
    const build = (n) => {
      let b = 'export function init(root) {\n  if (typeof window !== "undefined") {\n';
      for (let i = 0; i < n * 8; i++) b += `    var v${i} = compute(${i}, root);\n`;
      return `${b}    console.log("ready");\n  }\n  return root;\n}\n`;
    };
    assert.ok(build(2000).length > 590000);
    await assertNotSuperlinear(assert, 'one call in a big block', (n) => scan(build(n)), { sizes: SIZES, targetMs: 30 });
  });

  it('3 000 nested ifs around one call (186 s before) grow linearly with the depth', async () => {
    const build = (n) => {
      let b = 'export function g(x) {\n';
      for (let i = 0; i < n * 1.5; i++) b += 'if (x) {\n';
      b += 'console.log(x);\n';
      for (let i = 0; i < n * 1.5; i++) b += '}\n';
      return `${b}}\n`;
    };
    await assertNotSuperlinear(assert, 'nested ifs', (n) => scan(build(n)), { sizes: SIZES, targetMs: 30 });
  });

  it('4 000 calls under 20 nested ifs (14 s before) grow linearly with the call count', async () => {
    const build = (n) => {
      let b = 'export function g(x) {\n';
      for (let i = 0; i < 20; i++) b += 'if (x) {\n';
      for (let k = 0; k < n * 2; k++) b += `console.log(x, ${k}); y${k}();\n`;
      for (let i = 0; i < 20; i++) b += '}\n';
      return `${b}}\n`;
    };
    await assertNotSuperlinear(assert, 'many calls, nested ifs', (n) => scan(build(n)), { sizes: SIZES, targetMs: 30 });
  });

  it('4 000 calls in one else block of a reporter, and 4 000 debug-guarded calls, grow linearly', async () => {
    const build = (n) => {
      let b = 'export function g(cb, opts, x) {\n  if (cb) { cb(x) } else {\n';
      for (let k = 0; k < n * 2; k++) b += `    console.log(x);\n`;
      b += '  }\n';
      for (let k = 0; k < n * 2; k++) b += `  if (opts.debug) console.log(x, ${k});\n`;
      return `${b}}\n`;
    };
    await assertNotSuperlinear(assert, 'reporter else block and guarded calls', (n) => scan(build(n)), { sizes: SIZES, targetMs: 30 });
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

// Review of #6980 round 5 (34aa10ec, non-blocking notes c33/c34): two in-file
// call forms reach the function without a direct `f(…)` the caller scan can
// read — code built from a string (`eval("charge(c, true)")`, whose name the
// mask hides) and `arguments.callee(…)` inside the function itself. Any
// code-from-string or self-reference primitive in the file voids the proof.
describe('console — a file that builds code from strings, or calls through arguments.callee, proves no flag off (review of #6980, round 5)', () => {
  const priv = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";

  it('c33: `eval("charge(c, true)")` beside a direct `charge(c, false)` — an error', async () => {
    assert.deepStrictEqual(await consoleSeverities(`${priv}module.exports = (c) => { charge(c, false); return eval("charge(c, true)"); };\n`), { 2: 'error' });
  });

  it('c34: `arguments.callee(card, true)` inside the function — an error', async () => {
    const src = "function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  if (!debug && card.retry) return arguments.callee(card, true);\n  return card;\n}\nmodule.exports = (c) => charge(c, false);\n";
    assert.deepStrictEqual(await consoleSeverities(src), { 2: 'error' });
  });

  it('every other code-from-string or scope primitive — an error', async () => {
    for (const tail of [
      'export const pay = (c) => { charge(c, false); return new Function("c", "return charge(c, true)")(c); };\n',
      'export const pay = (c) => { charge(c, false); return Function("c", "return charge(c, true)")(c); };\n',
      'export const pay = (c) => { charge(c, false); const run = eval; return run("charge(c, true)"); };\n',
      'export const pay = (c) => { charge(c, false); return (0, eval)("charge(c, true)"); };\n',
      'export const pay = (c) => { charge(c, false); return globalThis.eval("charge(c, true)"); };\n',
      'export const pay = (c) => { charge(c, false); setTimeout("charge(c, true)", 0); };\n',
      'export const pay = (c) => { charge(c, false); return arguments["callee"]; };\n',
      'export const pay = (c, scope) => { with (scope) { charge(c, false); } };\n',
    ]) {
      assert.deepStrictEqual(await consoleSeverities(priv + tail), { 2: 'error' }, tail);
    }
  });

  it('still a warning: c32 — the only caller passes `false`, and the word eval only in a string or comment', async () => {
    assert.deepStrictEqual(await consoleSeverities(`${priv}module.exports = (c) => charge(c, false);\n`), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(`${priv}// never eval() or new Function here\nconst note = "with (x) arguments.callee eval(";\nexport const pay = (c) => charge(c, false);\nexport { note };\n`), { 2: 'warning' });
  });
});
