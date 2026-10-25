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
  it('warning: hono language.ts — inside `if (options.debug) { … }`', async () => {
    const src = 'export function detect(options, name, lang) {\n  if (options.debug) {\n    console.log(`Language detected from ${name}: ${lang}`)\n  }\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src), { 3: 'warning' });
  });

  it('warning: braceless `if (opts.isDebug && ready) console.log(x)` on a parameter', async () => {
    assert.deepStrictEqual(await consoleSeverities('export function f(opts, ready, x) {\n  if (opts.isDebug && ready) console.log(x)\n}\n'), { 2: 'warning' });
  });

  it('warning: `opts.verbose && console.log(x)` on a parameter; POSITIVE CONTROL: the same on a module-level `verbose`', async () => {
    assert.deepStrictEqual(await consoleSeverities('export function f(opts, x) {\n  opts.verbose && console.log(x)\n}\n'), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('let verbose = load()\nexport function f(x) {\n  verbose && console.log(x)\n}\n'), { 3: 'error' });
  });

  it('warning: TypeScript return types between the parameters and the body (hono `(c, options): string => {`)', async () => {
    assert.deepStrictEqual(await consoleSeverities('export const detect = (c: Context, options: Opts): string => {\n  if (options.debug) {\n    console.log(c)\n  }\n  return c\n}\n'), { 3: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('export function f(opts: Opts, x: number): Promise<void> {\n  if (opts.verbose) console.log(x)\n}\n'), { 2: 'warning' });
  });

  it('warning: a flag destructured from a parameter, in the signature or at the top of the body', async () => {
    assert.deepStrictEqual(await consoleSeverities('export function f(x, { debug }) {\n  if (debug) console.log(x)\n}\n'), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities('export function f(x, opts) {\n  const { verbose } = opts\n  if (verbose) console.log(x)\n}\n'), { 3: 'warning' });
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

  it('still a warning: a falsy-literal default in the file (hono language.ts: `debug: false` in DEFAULT_OPTIONS)', async () => {
    const src = 'export const DEFAULT_OPTIONS = { debug: false }\nexport const detect = (c, options) => {\n  if (options.debug) {\n    console.log(c)\n  }\n}\n';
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
    const off = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nexport function pay(card, debug) { return charge(card, debug); }\n";
    const on = "function charge(card, debug) {\n  if (debug) console.log(card);\n}\nfunction pay(card, debug) { return charge(card, debug); }\nexport const run = (card) => pay(card, 1);\n";
    assert.deepStrictEqual(await consoleSeverities(off), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(on), { 2: 'error' });
  });

  it('an exported function called with `true` from another file of the repo', async () => {
    const src = 'export function charge(card, debug) {\n  if (debug) console.log(card);\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { charge } from './a';\nexport const go = (c) => charge(c, true);\n" }), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { charge } from './a';\nexport const go = (c) => charge(c, false);\n" }), { 2: 'warning' });
  });

  it('c10: a committed .env that sets the process.env flag', async () => {
    const src = 'export function charge(card) {\n  if (process.env.DEBUG) console.log(card.number);\n}\n';
    assert.deepStrictEqual(await consoleSeverities(src, { '.env': 'DEBUG=1\n' }), { 2: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { '.env.example': 'DEBUG=\n' }), { 2: 'warning' });
  });

  it('still a warning: hono language.ts — an options object assembled from a falsy-default constant and the exported caller\'s parameter', async () => {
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
    assert.deepStrictEqual(await consoleSeverities(src), { 4: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(src.replace('debug: false', 'debug: true')), { 4: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'src/b.js': "import { DEFAULT_OPTIONS } from './a';\nDEFAULT_OPTIONS.debug = true;\n" }), { 4: 'error' });
  });
});

// Review of #6980 round 3 (comment 3ab0b21d): "every call the repo shows"
// has no extension list. A page, a template or a component calls too.
describe('console — callers in any text file of the repo (review of #6980, round 3)', () => {
  const SRC = "export function charge(card, debug) {\n  if (debug) console.log('charging', card.number);\n  return card;\n}\n";

  it('c18: an inline `<script type="module">` in public/index.html passes `true`', async () => {
    const page = "<!doctype html>\n<script type=\"module\">import { charge } from '../src/a.js'; charge({ number: 1 }, true);</script>\n";
    assert.deepStrictEqual(await consoleSeverities(SRC, { 'public/index.html': page }), { 2: 'error' });
  });

  it('a call outside any script the file can be read as: onclick (true, computed, a quoted value, a reference), a non-JS script type, a Vue template, Astro frontmatter, a Markdown fence, an .ejs template', async () => {
    const cases = {
      'public/a.html': '<button onclick="charge({}, true)">pay</button>\n',
      'public/a2.html': '<button onclick="charge(card, isDev())">pay</button>\n',
      'public/a3.html': '<button onclick="charge(card, \'on\')">pay</button>\n',
      'public/a4.html': '<button onclick="[card].forEach(charge)">pay</button>\n',
      'public/b.html': '<script type="text/template">charge({}, true)</script>\n',
      'src/C.vue': '<template><button @click="charge(card, true)">pay</button></template>\n<script setup>\nimport { charge } from "./a.js";\n</script>\n',
      'src/p.astro': '---\nimport { charge } from "./a.js";\ncharge(card, true);\n---\n<p>paid</p>\n',
      'docs/use.md': '```js\ncharge(card, true)\n```\n',
      'views/pay.ejs': '<% charge(card, true) %>\n',
    };
    for (const [rel, body] of Object.entries(cases)) {
      assert.deepStrictEqual(await consoleSeverities(SRC, { [rel]: body }), { 2: 'error' }, rel);
    }
  });

  it('still a warning: an inline script that leaves it off, prose that only names the function, and markup calls that pass nothing or false', async () => {
    const page = "<script type=\"module\">\nimport { charge } from '../src/a.js';\ncharge({ number: 1 });\ncharge({ number: 2 }, false);\n</script>\n<p>charge is the payment helper</p>\n";
    assert.deepStrictEqual(await consoleSeverities(SRC, { 'public/index.html': page }), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(SRC, { 'README.md': 'Call charge with a card.\n' }), { 2: 'warning' });
    // hono docs/MIGRATION.md: "Use `showRoutes()` in `hono/dev` instead."
    assert.deepStrictEqual(await consoleSeverities(SRC, { 'docs/MIGRATION.md': 'Use `charge()` in `lib/pay` instead.\n' }), { 2: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(SRC, { 'public/a.html': '<button onclick="charge({ number: 1 }, false)">pay</button>\n' }), { 2: 'warning' });
  });

  it('a write of an exported options constant from an inline script or a page attribute', async () => {
    const src = 'export const DEFAULTS = { debug: false }\nexport function charge(card, opts) {\n  if (opts.debug) console.log(card);\n}\nexport const pay = (card) => charge(card, DEFAULTS);\n';
    assert.deepStrictEqual(await consoleSeverities(src, { 'public/h.html': '<p>DEFAULTS are documented here.</p>\n' }), { 3: 'warning' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'public/i.html': '<script>DEFAULTS.debug = true;</script>\n' }), { 3: 'error' });
    assert.deepStrictEqual(await consoleSeverities(src, { 'public/j.html': '<body onload="DEFAULTS.debug = true">\n' }), { 3: 'error' });
  });
});

describe('console-intent — linear on large and deeply nested files (review of #6980)', () => {
  const { deliberateConsoleReason } = require('../src/core/console-intent');
  const { maskSource } = require('../src/core/source-strip');
  const timed = (src) => {
    const raw = src.split('\n');
    const masked = maskSource(src, 'a.js').split('\n');
    const t = Date.now();
    raw.forEach((l, i) => { const k = l.indexOf('console.log'); if (k >= 0) deliberateConsoleReason(raw, masked, i, k); });
    return Date.now() - t;
  };

  it('a 600 KB block with one call (16 s before the fix) stays under 2 s', () => {
    let b = 'export function init(root) {\n  if (typeof window !== "undefined") {\n';
    for (let i = 0; i < 16000; i++) b += `    var v${i} = compute(${i}, root);\n`;
    b += '    console.log("ready");\n  }\n  return root;\n}\n';
    assert.ok(b.length > 590000);
    const ms = timed(b);
    assert.ok(ms < 2000, `${ms} ms`);
  });

  it('3 000 nested ifs around one call (186 s before) stay under 2 s', () => {
    let b = 'export function g(x) {\n';
    for (let i = 0; i < 3000; i++) b += 'if (x) {\n';
    b += 'console.log(x);\n';
    for (let i = 0; i < 3000; i++) b += '}\n';
    b += '}\n';
    const ms = timed(b);
    assert.ok(ms < 2000, `${ms} ms`);
  });

  it('4 000 calls under 20 nested ifs (14 s before) stay under 2 s', () => {
    let b = 'export function g(x) {\n';
    for (let i = 0; i < 20; i++) b += 'if (x) {\n';
    for (let k = 0; k < 4000; k++) b += `console.log(x, ${k}); y${k}();\n`;
    for (let i = 0; i < 20; i++) b += '}\n';
    b += '}\n';
    const ms = timed(b);
    assert.ok(ms < 2000, `${ms} ms`);
  });

  it('4 000 calls in one else block of a reporter, and 4 000 debug-guarded calls, stay under 2 s', () => {
    let b = 'export function g(cb, opts, x) {\n  if (cb) { cb(x) } else {\n';
    for (let k = 0; k < 4000; k++) b += `    console.log(x);\n`;
    b += '  }\n';
    for (let k = 0; k < 4000; k++) b += `  if (opts.debug) console.log(x, ${k});\n`;
    b += '}\n';
    const ms = timed(b);
    assert.ok(ms < 2000, `${ms} ms`);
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
