// Control pairs for perf:event-cleanup: a listener registered a BOUNDED number
// of times per page load cannot pile up (src/core/listener-lifetime.js).
// Shapes from the 2026-10-21 precision corpus — django admin actions.js,
// nav_sidebar.js, OLMapWidget.js and rails activestorage ujs.js went quiet;
// rails guides.js (re-run on every `turbo:load`) and django
// DateTimeShortcuts.js (re-initialised by inlines.js on every added row) are
// real accumulations and keep firing. Each negative sits beside the leaky
// shape that differs from it in the one fact the rule now reads.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const PerformanceModule = require('../src/modules/performance');

function run(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-life-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new PerformanceModule()._checkMemoryLeakPatterns(root, {
      addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); },
    });
    return checks.filter((c) => !c.passed && c.name.startsWith('perf:event-cleanup:')).map((c) => c.name).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// django admin actions.js:102-245 shape: an initialiser reached once, from a
// DOMContentLoaded callback through a same-file `ready(fn)` helper.
const READY_ONCE = [
  '"use strict";',
  '{',
  '    window.Actions = function (boxes, options) {',
  '        document.addEventListener("keydown", (e) => { shift = e.shiftKey; });',
  '        document.addEventListener("keyup", (e) => { shift = e.shiftKey; });',
  '        document.getElementById(options.toggleId).addEventListener("click", toggleAll);',
  '        boxes.forEach(function (el) {',
  '            el.addEventListener("click", onBox);',
  '        });',
  '        window.addEventListener("pageshow", () => sync(boxes));',
  '    };',
  '    function ready(fn) {',
  '        if (document.readyState !== "loading") {',
  '            fn();',
  '        } else {',
  '            document.addEventListener("DOMContentLoaded", fn);',
  '        }',
  '    }',
  '    ready(function () {',
  '        const els = document.querySelectorAll("tr input.action-select");',
  '        if (els.length > 0) {',
  '            Actions(els);',
  '        }',
  '    });',
  '}',
].join('\n');

// rails guides.js shape: the same listeners, but the handler is registered
// for a variable event that is `turbo:load` — fired on every Turbo visit,
// while document and window survive the visit.
const TURBO_REPEAT = [
  '(function () {',
  '  "use strict";',
  "  var event = 'Turbo' in globalThis ? 'turbo:load' : 'DOMContentLoaded';",
  '  document.addEventListener(event, function () {',
  '    var button = document.getElementById("menu-button");',
  '    document.addEventListener("click", function (e) { close(button, e); });',
  '    document.addEventListener("keydown", function (e) { close(button, e); });',
  '    window.addEventListener("resize", function () { relayout(button); });',
  '  });',
  '}).call(this);',
].join('\n');

// django DateTimeShortcuts.js shape: an exported widget object whose
// per-input setup registers a document listener; inlines.js calls its init
// again on every added formset row.
const WIDGET_OBJECT = [
  '"use strict";',
  '{',
  '    const Shortcuts = {',
  '        init: function () {',
  '            for (const inp of document.getElementsByTagName("input")) {',
  '                Shortcuts.addClock(inp);',
  '            }',
  '        },',
  '        addClock: function (inp) {',
  '            const link = document.getElementById(inp.id + "_link");',
  '            link.addEventListener("click", open);',
  '            document.addEventListener("keyup", function (e) { if (e.key === "Escape") close(inp); });',
  '            document.addEventListener("keydown", function (e) { trap(inp, e); });',
  '        },',
  '    };',
  '    window.addEventListener("load", Shortcuts.init);',
  '    window.Shortcuts = Shortcuts;',
  '}',
].join('\n');
const REINIT_CALLER = [
  '"use strict";',
  '{',
  '    function onAdded() {',
  '        Shortcuts.init();',
  '    }',
  '    document.addEventListener("formset:added", onAdded);',
  '}',
].join('\n');

describe('perf:event-cleanup — listeners registered once per page load are not a leak', () => {
  it('NEGATIVE: an initialiser reached once from a DOMContentLoaded callback (django actions.js)', () => {
    assert.deepStrictEqual(run({ 'static/admin/js/actions.js': READY_ONCE }), []);
  });

  it('POSITIVE: the same listeners inside a handler of a REPEATING event (rails guides.js on turbo:load) still fire', () => {
    assert.deepStrictEqual(run({ 'assets/javascripts/guides.js': TURBO_REPEAT }), ['perf:event-cleanup:assets/javascripts/guides.js']);
  });

  it('NEGATIVE: the turbo shape registered for DOMContentLoaded itself runs once', () => {
    const once = TURBO_REPEAT.replace("var event = 'Turbo' in globalThis ? 'turbo:load' : 'DOMContentLoaded';\n", '').replace('addEventListener(event,', 'addEventListener("DOMContentLoaded",');
    assert.deepStrictEqual(run({ 'assets/javascripts/guides.js': once }), []);
  });

  it('NEGATIVE: an exported widget object no other file calls is initialised once, on load', () => {
    assert.deepStrictEqual(run({ 'static/admin/js/shortcuts.js': WIDGET_OBJECT }), []);
  });

  it('POSITIVE: the SAME widget object re-initialised by another source file (django inlines.js) still fires', () => {
    assert.deepStrictEqual(run({ 'static/admin/js/shortcuts.js': WIDGET_OBJECT, 'static/admin/js/inlines.js': REINIT_CALLER }), ['perf:event-cleanup:static/admin/js/shortcuts.js']);
  });

  it('NEGATIVE: a caller that is only a test file does not make the export re-runnable (django js_tests/)', () => {
    const test = 'QUnit.test("init", function (assert) { Shortcuts.init(); assert.ok(true); });';
    assert.deepStrictEqual(run({ 'static/admin/js/shortcuts.js': WIDGET_OBJECT, 'js_tests/admin/shortcuts.test.js': test }), []);
  });

  it('NEGATIVE: an exported initialiser called once at top level (django nav_sidebar.js)', () => {
    const src = [
      '"use strict";',
      '{',
      '    const toggle = document.getElementById("toggle-nav-sidebar");',
      '    if (toggle !== null) {',
      '        toggle.addEventListener("click", flip);',
      '    }',
      '    function initFilter() {',
      '        const nav = document.getElementById("nav-filter");',
      '        nav.addEventListener("change", check, false);',
      '        nav.addEventListener("input", check, false);',
      '        nav.addEventListener("keyup", check, false);',
      '    }',
      '    window.initFilter = initFilter;',
      '    initFilter();',
      '}',
    ].join('\n');
    assert.deepStrictEqual(run({ 'static/admin/js/nav_sidebar.js': src }), []);
  });

  it('NEGATIVE: a once-guarded start() other modules import (rails activestorage ujs.js)', () => {
    const src = [
      'let started = false',
      'export function start() {',
      '  if (!started) {',
      '    started = true',
      '    document.addEventListener("click", didClick, true)',
      '    document.addEventListener("submit", didSubmitForm, true)',
      '    document.addEventListener("ajax:before", didSubmitRemoteElement)',
      '  }',
      '}',
    ].join('\n');
    const index = 'import { start } from "./ujs"\nexport { start }\nstart()\n';
    assert.deepStrictEqual(run({ 'app/javascript/activestorage/ujs.js': src, 'app/javascript/activestorage/index.js': index }), []);
  });

  it('POSITIVE: the same start() WITHOUT the guard, imported elsewhere, still fires', () => {
    const src = [
      'export function start() {',
      '    document.addEventListener("click", didClick, true)',
      '    document.addEventListener("submit", didSubmitForm, true)',
      '    document.addEventListener("ajax:before", didSubmitRemoteElement)',
      '}',
    ].join('\n');
    const index = 'import { start } from "./ujs"\nexport { start }\nstart()\n';
    assert.deepStrictEqual(run({ 'app/javascript/activestorage/ujs.js': src, 'app/javascript/activestorage/index.js': index }), ['perf:event-cleanup:app/javascript/activestorage/ujs.js']);
  });

  it('POSITIVE: a React hook registering window listeners in an effect with no cleanup still fires', () => {
    const src = [
      'export function useViewport() {',
      '  useEffect(() => {',
      "    window.addEventListener('resize', onResize);",
      "    window.addEventListener('scroll', onScroll);",
      "    document.addEventListener('keydown', onKey);",
      '  }, []);',
      '}',
    ].join('\n');
    assert.deepStrictEqual(run({ 'src/hooks/useViewport.ts': src }), ['perf:event-cleanup:src/hooks/useViewport.ts']);
  });
});

describe('perf:event-cleanup — a node the registering code just created owns its listeners', () => {
  // django gis OLMapWidget.js:3-43 shape: a control's constructor creates its
  // own element and listens on it; the constructor runs per widget, and the
  // widgets are re-created on `formset:added`, so the call is not bounded —
  // but each run listens on a NEW node, which carries its listeners away.
  const control = (create) => [
    'class TypeControl extends ol.control.Control {',
    '    constructor(options) {',
    `        const element = ${create};`,
    '        super({ element: element });',
    '        element.addEventListener("click", switchType, false);',
    '        element.addEventListener("touchstart", switchType, false);',
    '        options.clearLink.addEventListener("click", clear);',
    '    }',
    '}',
    'document.addEventListener("formset:added", (ev) => { new TypeControl(ev.detail); });',
  ].join('\n');

  it('NEGATIVE: listeners on an element the constructor creates with document.createElement', () => {
    assert.deepStrictEqual(run({ 'static/gis/js/widget.js': control('document.createElement("div")') }), []);
  });

  it('POSITIVE: the same listeners on an element LOOKED UP (it existed before, and can be listened on again) still fire', () => {
    assert.deepStrictEqual(run({ 'static/gis/js/widget.js': control('document.getElementById(options.target)') }), ['perf:event-cleanup:static/gis/js/widget.js']);
  });
});
