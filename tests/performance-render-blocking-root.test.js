// perf:render-blocking — a synchronous <head> script whose own evaluation
// writes to the root element BEFORE first paint is blocking on purpose:
// django admin templates/admin/base.html:10 loads admin/js/theme.js, whose
// top-level `initTheme()` sets `document.documentElement.dataset.theme`
// from localStorage so the page never paints in the wrong colour scheme.
// Deferring it would cause exactly the flash it exists to prevent. The
// script is resolved to its file in the repo and READ — never judged by its
// name. Controls: a head script that only wires handlers, one that writes the
// root only from a click handler, one that cannot be found in the repo, and a
// second blocking script beside the guard keep firing.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PerformanceModule = require('../src/modules/performance');

function blocking(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-rb-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new PerformanceModule()._checkRenderBlocking(root, { addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } });
    return checks.filter((c) => !c.p).map((c) => `${c.n} ${c.message}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const BASE = (scripts) => [
  '{% load i18n static %}<!DOCTYPE html>',
  '<html lang="{{ LANGUAGE_CODE|default:"en-us" }}">',
  '<head>',
  '<title>{% block title %}{% endblock %}</title>',
  '<link rel="stylesheet" href="{% static "admin/css/base.css" %}">',
  ...scripts,
  '<script src="{% static \'admin/js/nav_sidebar.js\' %}" defer></script>',
  '</head>',
  '<body></body>',
  '</html>',
].join('\n');
const THEME_TAG = '  <script src="{% static "admin/js/theme.js" %}" {% csp_nonce_attr %}></script>';
const THEME_JS = [
  '"use strict";',
  '{',
  '    function setTheme(mode) {',
  '        if (mode !== "light" && mode !== "dark" && mode !== "auto") { mode = "auto"; }',
  '        document.documentElement.dataset.theme = mode;',
  '        localStorage.setItem("theme", mode);',
  '    }',
  '    function cycleTheme() { setTheme(localStorage.getItem("theme") === "dark" ? "light" : "dark"); }',
  '    function initTheme() {',
  '        const currentTheme = localStorage.getItem("theme");',
  '        currentTheme ? setTheme(currentTheme) : setTheme("auto");',
  '    }',
  '    window.addEventListener("load", function () {',
  '        Array.from(document.getElementsByClassName("theme-toggle")).forEach((btn) => btn.addEventListener("click", cycleTheme));',
  '    });',
  '    initTheme();',
  '}',
].join('\n');
const TPL = 'contrib/admin/templates/admin/base.html';
const JS = 'contrib/admin/static/admin/js/theme.js';

describe('perf:render-blocking — a pre-paint root-element writer is blocking on purpose', () => {
  it('NEGATIVE: django base.html + theme.js (top-level initTheme() -> documentElement.dataset.theme)', () => {
    assert.deepStrictEqual(blocking({ [TPL]: BASE([THEME_TAG]), [JS]: THEME_JS }), []);
  });

  it('POSITIVE: the same script name when the root is written only from a click handler still fires', () => {
    const lateOnly = THEME_JS.replace('    initTheme();\n', '');
    assert.deepStrictEqual(blocking({ [TPL]: BASE([THEME_TAG]), [JS]: lateOnly }), [`perf:render-blocking:${TPL} 1 render-blocking script(s) in <head>`]);
  });

  it('POSITIVE: a head script that cannot be found in the repo still fires (unread is not proven)', () => {
    assert.deepStrictEqual(blocking({ [TPL]: BASE([THEME_TAG]) }), [`perf:render-blocking:${TPL} 1 render-blocking script(s) in <head>`]);
  });

  it('POSITIVE: an ordinary app script in <head> still fires', () => {
    const app = '  <script src="{% static "admin/js/app.js" %}"></script>';
    const appJs = 'document.addEventListener("DOMContentLoaded", () => { document.querySelector("#main").classList.add("ready"); });';
    assert.deepStrictEqual(blocking({ [TPL]: BASE([app]), 'contrib/admin/static/admin/js/app.js': appJs }), [`perf:render-blocking:${TPL} 1 render-blocking script(s) in <head>`]);
  });

  it('POSITIVE: a second blocking script beside the guard still fires', () => {
    const app = '  <script src="/static/vendor/jquery.js"></script>';
    const fired = blocking({ [TPL]: BASE([THEME_TAG, app]), [JS]: THEME_JS });
    assert.strictEqual(fired.length, 1);
    assert.ok(fired[0].startsWith(`perf:render-blocking:${TPL} `), fired[0]);
  });
});

describe('perf:render-blocking — the root writer must actually run at evaluation', () => {
  it('POSITIVE: an object-literal method that writes the root, never called at load, still fires', () => {
    const objJs = 'const theme = {\n  apply(mode) {\n    document.documentElement.dataset.theme = mode;\n  },\n};\nwindow.theme = theme;\n';
    assert.deepStrictEqual(blocking({ [TPL]: BASE([THEME_TAG]), [JS]: objJs }), [`perf:render-blocking:${TPL} 1 render-blocking script(s) in <head>`]);
  });

  it('NEGATIVE: the same method called at top level is a pre-paint writer', () => {
    const objJs = 'const theme = {\n  apply(mode) {\n    document.documentElement.dataset.theme = mode;\n  },\n};\ntheme.apply(localStorage.getItem("theme") || "auto");\n';
    assert.deepStrictEqual(blocking({ [TPL]: BASE([THEME_TAG]), [JS]: objJs }), []);
  });
});

// ── Adversarial review of #6978 (comment 913ef1e3, finding 1): each fixture
// fired on main 62a44add and went silent on the branch.
describe('perf:render-blocking — review 913ef1e3 positive controls', () => {
  const HEAD = (tag) => `<html><head>${tag}</head><body></body></html>`;
  const FIRES = ['perf:render-blocking:index.html 1 render-blocking script(s) in <head>'];

  it('only the src attribute names the script (data-fallback="js/theme.js" does not exempt vendor.js)', () => {
    assert.deepStrictEqual(blocking({
      'index.html': HEAD('<script src="js/vendor.js" data-fallback="js/theme.js"></script>'),
      'js/vendor.js': 'doHeavy();\n',
      'js/theme.js': 'document.documentElement.dataset.theme = "dark";\n',
    }), FIRES);
  });

  it('a root write followed by other top-level work (a loop, a polyfill loader) is not a pre-paint guard', () => {
    assert.deepStrictEqual(blocking({
      'index.html': HEAD('<script src="theme.js"></script>'),
      'theme.js': 'document.documentElement.dataset.theme = localStorage.t;\nfor (let i=0;i<5e7;i++){ x+=i; }\nloadAllPolyfills();\n',
    }), FIRES);
  });

  it('an app bundle that removes `no-js` and then boots the app is not a pre-paint guard', () => {
    const fns = Array.from({ length: 300 }, (_, i) => `function part${i}(){ return render(${i}); }`).join('\n');
    assert.deepStrictEqual(blocking({
      'index.html': HEAD('<script src="js/app.js"></script>'),
      'js/app.js': `document.documentElement.classList.remove("no-js");\n${fns}\nmount(document.getElementById("root"));\n`,
    }), FIRES);
  });

  it('a large script whose only top-level work is the root write is still not exempt (a guard is small)', () => {
    const fns = Array.from({ length: 300 }, (_, i) => `function unused${i}(){ return ${i}; }`).join('\n');
    assert.deepStrictEqual(blocking({
      'index.html': HEAD('<script src="js/theme.js"></script>'),
      'js/theme.js': `${fns}\ndocument.documentElement.dataset.theme = localStorage.getItem("t") || "auto";\n`,
    }), FIRES);
  });

  it('control: an inline-style no-flash guard (matchMedia + getItem + one root write) stays exempt', () => {
    assert.deepStrictEqual(blocking({
      'index.html': HEAD('<script src="/js/no-flash.js"></script>'),
      'js/no-flash.js': 'const t = localStorage.getItem("theme");\nif (t === "dark" || (!t && window.matchMedia("(prefers-color-scheme: dark)").matches)) {\n  document.documentElement.classList.add("dark");\n}\n',
    }), []);
  });

  it('the writer analysis is linear enough for a 400-function same-file call chain', { timeout: 20000 }, async () => {
    // The reviewer's shape: each function calls the NEXT one and the writer
    // is defined last, so a pass in source order promotes one caller at a
    // time (74 s on 24d86bd4).
    const chainOf = (n) => {
      const chain = Array.from({ length: n }, (_, i) => `function f${i}(){ f${i + 1}(); }`);
      chain.push(`function f${n}(){ document.documentElement.dataset.t = 1; }`, 'f0();');
      return chain.join('\n');
    };
    const mod = new PerformanceModule();
    assert.strictEqual(mod._writesRootAtEvaluation(chainOf(400), 'chain.js'), true);
    // Growth, not a wall clock: 8x the chain must not cost ~64x (the fix removed a 74 s fixpoint).
    // maxEscalation 1: the writer analysis still has a small quadratic term that only shows above ~800
    // functions (measured 2026-11-02: 800 -> 3.8 ms, 1600 -> 10.9, 3200 -> 37.4), so the climb is off here.
    await assertNotSuperlinear(assert, 'writer fixpoint', (n) => { const src = chainOf(n); return () => mod._writesRootAtEvaluation(src, 'chain.js'); }, { sizes: [50, 400], maxEscalation: 1 });
  });
});

describe('perf:render-blocking — review 86715142: everything the guard runs is checked, transitively', () => {
  const HEAD = '<html><head><script src="js/theme.js"></script></head><body><main></main></body></html>';
  const FIRES = ['perf:render-blocking:index.html 1 render-blocking script(s) in <head>'];
  it('POSITIVE: a loop and a loader inside a function the guard calls', () => {
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': 'function heavy(){ for (let i=0;i<1e8;i++){} loadPolyfills(); }\nfunction init(){ heavy(); document.documentElement.classList.add("js"); }\ninit();\n' }), FIRES);
  });
  it('POSITIVE: a loop and document.write inside the writer itself', () => {
    const js = 'function init(){\n  document.documentElement.dataset.theme = localStorage.getItem("t") || "light";\n  for (let i = 0; i < 1e8; i++) { window.__x = (window.__x||0) + i; }\n  document.write(\'<script src="/js/big-bundle.js"><\\/script>\');\n}\ninit();\n';
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': js }), FIRES);
  });
  it('POSITIVE: getItem on an arbitrary object is not the storage lookup', () => {
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': 'var store = { getItem: function(k){ for (var i=0;i<1e8;i++){} return "dark"; } };\ndocument.documentElement.dataset.theme = store.getItem("t");\n' }), FIRES);
  });
  it('POSITIVE: a same-file function named matchMedia is not the platform lookup', () => {
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': 'function matchMedia(q){ var s=0; for (var i=0;i<1e8;i++){ s+=i; } return {matches:s>0}; }\ndocument.documentElement.dataset.dark = matchMedia("(prefers-color-scheme: dark)").matches;\n' }), FIRES);
  });
  it('control: setTheme/initTheme with storage reads and writes stays exempt', () => {
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': 'function setTheme(m){ document.documentElement.dataset.theme = m; localStorage.setItem("theme", m); }\nfunction initTheme(){ setTheme(window.localStorage.getItem("theme") || (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "auto")); }\ninitTheme();\n' }), []);
  });
});

describe('perf:render-blocking — review c3237121: recursion and calls the index cannot resolve', () => {
  const HEAD = '<html><head><script src="js/theme.js"></script></head><body><main></main></body></html>';
  const FIRES = ['perf:render-blocking:index.html 1 render-blocking script(s) in <head>'];
  for (const [label, js] of [
    ['direct recursion', 'function fib(n){ if (n < 2) return n; return fib(n-1) + fib(n-2); }\nfunction init(){ window.__seed = fib(38); document.documentElement.dataset.theme = "dark"; }\ninit();\n'],
    ['mutual recursion', 'function a(n){ return n ? b(n - 1) : 0; }\nfunction b(n){ return n ? a(n - 1) : 0; }\nfunction init(){ a(1e6); document.documentElement.dataset.theme = "dark"; }\ninit();\n'],
    ['an indexed call `[heavy][0]()`', 'function heavy(){ for (let i=0;i<1e8;i++){} }\ndocument.documentElement.dataset.theme = "dark";\n[heavy][0]();\n'],
    ['a parenthesised callee `(heavy)()`', 'function heavy(){ for (let i=0;i<1e8;i++){} }\ndocument.documentElement.dataset.theme = "dark";\n(heavy)();\n'],
    ['a computed member call', 'const tasks = { run: function(){ loadPolyfills(); } };\nconst k = "run";\ndocument.documentElement.dataset.theme = "dark";\ntasks[k]();\n'],
    ['a curried call', 'function make(){ return function(){ loadPolyfills(); }; }\ndocument.documentElement.dataset.theme = "dark";\nmake()();\n'],
  ]) {
    it(`POSITIVE: ${label} disqualifies the guard`, () => {
      assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': js }), FIRES);
    });
  }
  it('control: an owner-qualified writer method and an IIFE wrapper stay exempt', () => {
    assert.deepStrictEqual(blocking({ 'index.html': HEAD, 'js/theme.js': '(function(){\n  const theme = { apply(m){ document.documentElement.dataset.theme = m; } };\n  theme.apply(localStorage.getItem("t") || "light");\n})();\n' }), []);
  });
});
