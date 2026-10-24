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
