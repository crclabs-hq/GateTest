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
const { assertNotSuperlinear } = require('./helpers/bounded-work');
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

  it('QUIET: the same start() WITHOUT the guard, imported elsewhere and called once, is page-init (no evidence it re-runs)', () => {
    const src = [
      'export function start() {',
      '    document.addEventListener("click", didClick, true)',
      '    document.addEventListener("submit", didSubmitForm, true)',
      '    document.addEventListener("ajax:before", didSubmitRemoteElement)',
      '}',
    ].join('\n');
    const index = 'import { start } from "./ujs"\nexport { start }\nstart()\n';
    assert.deepStrictEqual(run({ 'app/javascript/activestorage/ujs.js': src, 'app/javascript/activestorage/index.js': index }), []);
  });

  it('POSITIVE: the same start() WITHOUT the guard, handed to a turbo:load handler elsewhere, re-runs on every visit', () => {
    const src = 'export function start() {\n    document.addEventListener("click", didClick, true)\n    document.addEventListener("submit", didSubmitForm, true)\n    document.addEventListener("ajax:before", didSubmitRemoteElement)\n}';
    const index = 'import { start } from "./ujs"\ndocument.addEventListener("turbo:load", start)\n';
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

  it('NEGATIVE (GT-F.263): the same listeners on an element LOOKED UP in this function go with that element (go-gitea LabelEdit.ts)', () => {
    assert.deepStrictEqual(run({ 'static/gis/js/widget.js': control('document.getElementById(options.target)') }), []);
  });

  it('POSITIVE: the same constructor registering on `document` (alive for the whole page) still fires', () => {
    const src = control('document.createElement("div")').replace(/element\.addEventListener|options\.clearLink\.addEventListener/g, 'document.addEventListener');
    assert.deepStrictEqual(run({ 'static/gis/js/widget.js': src }), ['perf:event-cleanup:static/gis/js/widget.js']);
  });


});

describe('perf:event-cleanup — a per-operation receiver is discarded with its listeners', () => {
  // rails activestorage direct_upload_controller.js:65-97 / actiontext
  // attachment_upload.js:23-61 shape: the delegate is handed the upload's
  // XMLHttpRequest and listens on it and on its `.upload`; the request object
  // exists for one upload and is garbage once it ends.
  const DELEGATE = (param) => [
    'export class UploadController {',
    `  directUploadWillStoreFileWithXHR(${param}) {`,
    `    ${param}.upload.addEventListener("progress", (e) => this.progress(e))`,
    `    ${param}.upload.addEventListener("loadend", () => this.simulate(${param}))`,
    '  }',
    `  simulate(${param}) {`,
    `    ${param}.addEventListener("loadend", () => this.done())`,
    '  }',
    '}',
  ].join('\n');

  it('NEGATIVE: listeners on the XMLHttpRequest a delegate is handed (`xhr`, `xhr.upload`)', () => {
    assert.deepStrictEqual(run({ 'app/javascript/upload.js': DELEGATE('xhr') }), []);
  });

  it('NEGATIVE (GT-F.263): the same listeners on any element the caller hands over (`target`) die with that element', () => {
    assert.deepStrictEqual(run({ 'app/javascript/upload.js': DELEGATE('target') }), []);
  });


  it('NEGATIVE: listeners on single-use objects the file constructs (XMLHttpRequest, FileReader, Image)', () => {
    const src = [
      'export class BlobRecord {',
      '  constructor(file) {',
      '    this.xhr = new XMLHttpRequest',
      '    this.reader = new FileReader()',
      '    const img = new Image()',
      '    this.xhr.addEventListener("load", (e) => this.loaded(e))',
      '    this.xhr.addEventListener("error", (e) => this.failed(e))',
      '    this.reader.addEventListener("load", (e) => this.read(e))',
      '    img.addEventListener("load", () => this.sized(img))',
      '  }',
      '}',
    ].join('\n');
    assert.deepStrictEqual(run({ 'app/javascript/blob_record.js': src }), []);
  });

  // hono src/adapter/cloudflare-workers/websocket.ts:16-43 shape: the server
  // end of a per-request `new WebSocketPair()`, closed through the context.
  const PAIR = (close) => [
    'export const upgrade = defineHelper(async (c, events) => {',
    '  const pair = new WebSocketPair()',
    '  const client: WebSocket = pair[0]',
    '  const server: WebSocket = pair[1]',
    `  const ctx = new Context({ close: (code, reason) => ${close}, raw: server })`,
    "  server.addEventListener('close', (evt: CloseEvent) => events.onClose?.(evt, ctx))",
    "  server.addEventListener('message', (evt: MessageEvent) => events.onMessage?.(evt, ctx))",
    "  server.addEventListener('error', (evt: Event) => events.onError?.(evt, ctx))",
    '  return new Response(null, { status: 101, webSocket: client })',
    '})',
  ].join('\n');

  it('NEGATIVE: the server end of a WebSocketPair the file closes', () => {
    assert.deepStrictEqual(run({ 'src/adapter/workers/websocket.ts': PAIR('server.close(code, reason)') }), []);
  });

  it('POSITIVE: the same socket never closed still fires (the open socket is the leak)', () => {
    assert.deepStrictEqual(run({ 'src/adapter/workers/websocket.ts': PAIR('undefined') }), ['perf:event-cleanup:src/adapter/workers/websocket.ts']);
  });
});

// ── Adversarial review of #6978 (comment 913ef1e3): each fixture fired on
// main 62a44add and went silent on the branch. Each is a real accumulation
// and must fire.
describe('perf:event-cleanup — review 913ef1e3 positive controls', () => {
  const LISTENERS = 'window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);';

  it('finding 2: listeners AFTER a once-guard block run on every call (turbo:load re-runs start())', () => {
    const src = [
      'let started=false;',
      'function start(){',
      '  if (!started) { started = true; console.log("boot"); }',
      `  ${LISTENERS}`,
      '}',
      'document.addEventListener("turbo:load", start);',
    ].join('\n');
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 2 control: the same listeners INSIDE the guard block run once', () => {
    const src = [
      'let started=false;',
      'function start(){',
      `  if (!started) { started = true; ${LISTENERS} }`,
      '}',
      'document.addEventListener("turbo:load", start);',
    ].join('\n');
    assert.deepStrictEqual(run({ 'src/a.js': src }), []);
  });

  it('finding 3: a helper that calls its callback from a turbo:load arrow re-runs it on every visit', () => {
    const src = `function onVisit(fn){ document.addEventListener("turbo:load", () => fn()); }\nonVisit(function(){\n  ${LISTENERS}\n});\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 3: a helper that calls its callback from a setInterval callback re-runs it every tick', () => {
    const src = `function every(fn){ setInterval(function(){ fn(); }, 1000); }\nevery(function(){\n  ${LISTENERS}\n});\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 4: a module-level XMLHttpRequest re-used by a polled function accumulates listeners', () => {
    const src = 'const xhr = new XMLHttpRequest();\nfunction poll(){\n  xhr.addEventListener("load", a); xhr.addEventListener("error", b); xhr.addEventListener("timeout", c);\n  xhr.open("GET","/x"); xhr.send();\n}\nsetInterval(poll, 5000);\n';
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 4: a module-level Image re-used by an exported preload()', () => {
    const src = 'const img = new Image();\nexport function preload(src){ img.addEventListener("load", a); img.addEventListener("error", b); img.addEventListener("abort", c); img.src = src; }\n';
    assert.deepStrictEqual(run({ 'src/a.js': src, 'src/b.js': 'import {preload} from "./a"; items.forEach(i => preload(i));\n' }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 4: a long-lived `this.xhr` built elsewhere and listened on from a method', () => {
    const src = 'export class Feed {\n  constructor(){ this.xhr = openStream("/events"); }\n  subscribe(){ this.xhr.addEventListener("message", a); this.xhr.addEventListener("error", b); this.xhr.addEventListener("open", c); }\n}\nconst feed = new Feed();\nbutton.addEventListener("click", () => feed.subscribe());\n';
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 4 control: `this.xhr = new XMLHttpRequest` listened on in the SAME function stays quiet (rails blob_record.js)', () => {
    const src = 'export class BlobRecord {\n  constructor(url) {\n    this.xhr = new XMLHttpRequest\n    this.xhr.open("POST", url, true)\n    this.xhr.addEventListener("load", e => this.loaded(e))\n    this.xhr.addEventListener("error", e => this.failed(e))\n    this.xhr.addEventListener("abort", e => this.failed(e))\n  }\n}\n';
    assert.deepStrictEqual(run({ 'app/javascript/blob_record.js': src }), []);
  });

  it('finding 5: an export re-run from a Vue component', () => {
    const src = `window.Setup = function(){\n  ${LISTENERS}\n};\nSetup();\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src, 'src/App.vue': '<script>export default { mounted(){ Setup(); } }</script>\n' }), ['perf:event-cleanup:src/a.js']);
  });

  it('finding 5: an export re-run from an ERB layout on turbo:load', () => {
    const src = `window.Setup = function(){\n  ${LISTENERS}\n};\nSetup();\n`;
    assert.deepStrictEqual(run({
      'app/javascript/a.js': src,
      'app/views/layouts/application.html.erb': '<script>document.addEventListener("turbo:load", function(){ Setup(); });</script>\n',
    }), ['perf:event-cleanup:app/javascript/a.js']);
  });
});

describe('perf:event-cleanup — review 86715142: a guard whose flag is reset is no guard', () => {
  const LISTENERS = 'window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);';
  it('POSITIVE: `started = false` elsewhere re-arms the guard (stop() on turbo:before-visit, start() on turbo:load)', () => {
    const a = `let started = false;\nexport function start(){\n  if (!started) { started = true;\n    ${LISTENERS}\n  }\n}\nexport function stop(){ started = false; }\nstart();\n`;
    const b = 'import {start, stop} from "./a"; document.addEventListener("turbo:before-visit", stop); document.addEventListener("turbo:load", start);\n';
    assert.deepStrictEqual(run({ 'src/a.js': a, 'src/b.js': b }), ['perf:event-cleanup:src/a.js']);
  });
  it('control: the flag only ever set to true (declared false) is a guard', () => {
    const a = `let started = false;\nexport function start(){\n  if (!started) { started = true;\n    ${LISTENERS}\n  }\n}\nstart();\n`;
    assert.deepStrictEqual(run({ 'src/a.js': a, 'src/b.js': 'import {start} from "./a"; document.addEventListener("turbo:load", start);\n' }), []);
  });
});

describe('perf:event-cleanup — review 86715142: a callback called inside a loop of the helper runs per iteration', () => {
  const LISTENERS = 'window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);';
  it('POSITIVE: `for await (const ev of visits()) fn(ev)` calls the callback per event', () => {
    const src = `async function onEach(fn){ for await (const ev of visits()) fn(ev); }\nonEach(function(){\n  ${LISTENERS}\n});\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('POSITIVE: a while loop around the call', () => {
    const src = `function pump(fn){ while (next()) { fn(); } }\npump(function(){\n  ${LISTENERS}\n});\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
});

describe('perf:event-cleanup — review 86715142: a lazily initialised request object is re-used', () => {
  it('POSITIVE: `if (!xhr) xhr = new XMLHttpRequest()` on a module-level binding, polled', () => {
    const src = 'let xhr;\nfunction poll(){\n  if (!xhr) xhr = new XMLHttpRequest();\n  xhr.addEventListener("load", a); xhr.addEventListener("error", b); xhr.addEventListener("timeout", c);\n  xhr.open("GET","/x"); xhr.send();\n}\nsetInterval(poll, 5000);\n';
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('POSITIVE: `if (!this.xhr) this.xhr = new XMLHttpRequest()` in a re-run method', () => {
    const src = 'export class Poller {\n  poll(){\n    if (!this.xhr) this.xhr = new XMLHttpRequest();\n    this.xhr.addEventListener("load", a); this.xhr.addEventListener("error", b); this.xhr.addEventListener("timeout", c);\n  }\n}\n';
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('POSITIVE: `xhr = xhr || new XMLHttpRequest()`', () => {
    const src = 'let xhr;\nexport function poll(){\n  xhr = xhr || new XMLHttpRequest();\n  xhr.addEventListener("load", a); xhr.addEventListener("error", b); xhr.addEventListener("timeout", c);\n}\n';
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('control: built and listened on in the same block (rails file_checksum.js create())', () => {
    const src = 'export class FileChecksum {\n  create(callback) {\n    if (config) {\n      this.fileReader = new FileReader\n      this.fileReader.addEventListener("load", e => this.loaded(e))\n      this.fileReader.addEventListener("error", e => this.failed(e))\n      this.fileReader.addEventListener("abort", e => this.failed(e))\n      this.readNextChunk()\n    } else {\n      callback("unsupported")\n    }\n  }\n}\n';
    assert.deepStrictEqual(run({ 'app/javascript/file_checksum.js': src }), []);
  });
  it('control: an ASI statement after a destructuring line (rails blob_upload.js constructor)', () => {
    const src = 'export class BlobUpload {\n  constructor(blob) {\n    const { url, headers } = blob.directUploadData\n\n    this.xhr = new XMLHttpRequest\n    this.xhr.addEventListener("load", e => this.loaded(e))\n    this.xhr.addEventListener("error", e => this.failed(e))\n    this.xhr.addEventListener("abort", e => this.failed(e))\n  }\n}\n';
    assert.deepStrictEqual(run({ 'app/javascript/blob_upload.js': src }), []);
  });
});

describe('perf:event-cleanup — review 86715142: callers in any template language re-run an export', () => {
  const SETUP = 'window.Setup = function(){\n  window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);\n};\nSetup();\n';
  const TURBO = 'document.addEventListener("turbo:load", function(){ Setup(); });';
  for (const [label, js, file, body] of [
    ['HAML :javascript filter', 'app/javascript/a.js', 'app/views/layouts/application.html.haml', `%html\n  %body\n    :javascript\n      ${TURBO}\n`],
    ['Slim javascript: block', 'app/javascript/a.js', 'app/views/layouts/application.html.slim', `html\n  body\n    javascript:\n      ${TURBO}\n`],
    ['Pug script. block', 'public/a.js', 'views/layout.pug', `html\n  body\n    script.\n      ${TURBO}\n`],
    ['Razor _Layout.cshtml', 'wwwroot/js/a.js', 'Views/Shared/_Layout.cshtml', `<script>${TURBO}</script>\n`],
    ['JSP layout', 'webapp/js/a.js', 'webapp/WEB-INF/layout.jsp', `<script>${TURBO}</script>\n`],
    ['a template language nobody has heard of', 'static/a.js', 'templates/base.zzz', `<script>${TURBO}</script>\n`],
  ]) {
    it(`POSITIVE: ${label}`, () => {
      assert.deepStrictEqual(run({ [js]: SETUP, [file]: body }), [`perf:event-cleanup:${js}`]);
    });
  }
  it('control: a binary file that happens to contain the bytes is not a caller', () => {
    const fs = require('fs'); const os = require('os'); const path = require('path');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-bin-'));
    try {
      fs.mkdirSync(path.join(root, 'static'), { recursive: true });
      fs.writeFileSync(path.join(root, 'static', 'a.js'), SETUP);
      fs.writeFileSync(path.join(root, 'static', 'blob.dat'), Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from('Setup()')]));
      const checks = [];
      new PerformanceModule()._checkMemoryLeakPatterns(root, { addCheck(n, p, d = {}) { checks.push({ n, p }); } });
      assert.deepStrictEqual(checks.filter((c) => !c.p && c.n.startsWith('perf:event-cleanup:')).map((c) => c.n), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('perf:event-cleanup — review c3237121: one object built outside a loop, listened on inside it', () => {
  const L = 'xhr.addEventListener("load",a); xhr.addEventListener("error",b); xhr.addEventListener("timeout",c);';
  it('POSITIVE: `const xhr = new XMLHttpRequest()` before `for (;;) { … listeners … }` re-uses one object', () => {
    const src = `export async function pollForever(url){\n  const xhr = new XMLHttpRequest();\n  for (;;) {\n    await sleep(1000);\n    ${L}\n    xhr.open("GET", url); xhr.send();\n  }\n}\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('POSITIVE: the same with a while loop and an assignment', () => {
    const src = `export async function pollForever(url){\n  let xhr;\n  xhr = new XMLHttpRequest();\n  while (true) {\n    ${L}\n    xhr.send();\n    await sleep(1000);\n  }\n}\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), ['perf:event-cleanup:src/a.js']);
  });
  it('control: `const xhr = new XMLHttpRequest()` INSIDE the loop body is per operation', () => {
    const src = `export function fetchAll(urls){\n  for (const u of urls) {\n    const xhr = new XMLHttpRequest();\n    ${L}\n    xhr.open("GET", u); xhr.send();\n  }\n}\n`;
    assert.deepStrictEqual(run({ 'src/a.js': src }), []);
  });
});

describe('perf:event-cleanup — review c3237121: a classic script\'s top-level guard flag is a page global', () => {
  const LISTENERS = 'window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);';
  const A = `var booted = false;\nfunction boot(){\n  if (!booted) { booted = true;\n    ${LISTENERS}\n  }\n}\nboot();\n`;
  it('POSITIVE: another classic script resets the flag and re-boots on turbo:load', () => {
    assert.deepStrictEqual(run({ 'js/a.js': A, 'js/b.js': 'document.addEventListener("turbo:load", function(){ booted = false; boot(); });\n' }), ['perf:event-cleanup:js/a.js']);
  });
  it('control: the same classic script whose flag no other file names is a guard', () => {
    assert.deepStrictEqual(run({ 'js/a.js': A }), []);
  });
  it('control: a module-scoped flag is private to the module (rails ujs.js shape)', () => {
    const mod = `let booted = false\nexport function boot(){\n  if (!booted) { booted = true\n    ${LISTENERS}\n  }\n}\n`;
    assert.deepStrictEqual(run({ 'js/a.js': mod, 'js/b.js': 'document.addEventListener("turbo:load", function(){ booted = false; boot(); });\nimport { boot } from "./a"\n' }), []);
  });
});

describe('perf:event-cleanup — reading a classic script stays linear', () => {
  it('thousands of leading doc comments and no "use strict" directive do not backtrack', async () => {
    const sourceOf = (n) => {
      const docs = Array.from({ length: n }, (_, i) => `/** doc ${i} */\nvar v${i} = ${i};`).join('\n');
      return `${docs}\nfunction boot(){ window.addEventListener("a", f); window.addEventListener("b", g); document.addEventListener("c", h); }\nboot();\n`;
    };
    const mod = new PerformanceModule();
    const count = (src) => mod._leakyListenerCount(src, { raw: src, isExternallyReferenced: () => true });
    assert.ok(count(sourceOf(3000)) !== undefined, 'the 3000-comment source is read');
    // Growth, not a wall clock: 8x the comments must cost ~8x.
    await assertNotSuperlinear(assert, '_leakyListenerCount', (n) => { const src = sourceOf(n); return () => count(src); }, { sizes: [375, 3000] });
  });
});

describe('perf:event-cleanup — review c3237121: callers the index used not to read', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const SETUP = 'window.Setup = function(){\n  window.addEventListener("resize",a); window.addEventListener("scroll",b); document.addEventListener("keydown",c);\n};\nSetup();\n';
  const CALLER = '<script>document.addEventListener("turbo:load", function(){ Setup(); });</script>\n';
  const runBuf = (files) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-idx-'));
    try {
      for (const [rel, body] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), body);
      }
      const checks = [];
      new PerformanceModule()._checkMemoryLeakPatterns(root, { addCheck(n, p) { checks.push({ n, p }); } });
      return checks.filter((c) => !c.p && c.n.startsWith('perf:event-cleanup:')).map((c) => c.n);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  };
  const utf16le = (s) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  const utf16be = (s) => { const le = Buffer.from(s, 'utf16le'); const be = Buffer.alloc(le.length); for (let i = 0; i < le.length; i += 2) { be[i] = le[i + 1]; be[i + 1] = le[i]; } return Buffer.concat([Buffer.from([0xfe, 0xff]), be]); };
  const utf32le = (s) => { const out = [0xff, 0xfe, 0, 0]; for (const ch of s) { const c = ch.codePointAt(0); out.push(c & 255, (c >> 8) & 255, (c >> 16) & 255, 0); } return Buffer.from(out); };
  for (const [label, enc] of [['UTF-16LE', utf16le], ['UTF-16BE', utf16be], ['UTF-32LE', utf32le]]) {
    it(`POSITIVE: a ${label} template with a BOM is text, and its caller counts`, () => {
      assert.deepStrictEqual(runBuf({ 'wwwroot/js/a.js': SETUP, 'Views/Shared/_Layout.cshtml': enc(CALLER) }), ['perf:event-cleanup:wwwroot/js/a.js']);
    });
  }
  it('POSITIVE: a caller under vendor/', () => {
    assert.deepStrictEqual(runBuf({ 'app/javascript/a.js': SETUP, 'vendor/theme/layout.html': CALLER }), ['perf:event-cleanup:app/javascript/a.js']);
  });
  it('POSITIVE: a caller in a gitignored generated page', () => {
    assert.deepStrictEqual(runBuf({ '.gitignore': 'generated/\n', 'src/a.js': SETUP, 'generated/index.html': CALLER }), ['perf:event-cleanup:src/a.js']);
  });
  it('POSITIVE: a caller in built output (dist/)', () => {
    assert.deepStrictEqual(runBuf({ 'src/a.js': SETUP, 'dist/index.html': CALLER }), ['perf:event-cleanup:src/a.js']);
  });
});

describe('perf:event-cleanup — GT-F.263: only a listener on a page-lifetime target can pile up', () => {
  const G3 = (recv) => ['export function initThing() {', `  ${recv}.addEventListener('click', a);`, `  ${recv}.addEventListener('keydown', b);`, `  ${recv}.addEventListener('focus', c);`, '}'].join('\n');
  const other = { 'src/caller.js': "import { initThing } from './thing.js'; document.addEventListener('turbo:load', () => initThing());" };
  const fires = (src, extra = other) => run({ 'src/thing.js': src, ...extra });

  it('FIRE: three document listeners in an exported init that a repeating event re-runs', () => {
    assert.deepStrictEqual(fires(G3('document')), ['perf:event-cleanup:src/thing.js']);
  });
  it('FIRE: the same on window', () => {
    assert.deepStrictEqual(fires(G3('window')), ['perf:event-cleanup:src/thing.js']);
  });
  it('FIRE: a React effect adding document listeners with no cleanup', () => {
    const src = ["import { useEffect } from 'react';", 'export function Panel() {', '  useEffect(() => {', "    document.addEventListener('click', a);", "    document.addEventListener('keydown', b);", "    window.addEventListener('resize', c);", '  }, []);', '  return null;', '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/Panel.tsx': src }), ['perf:event-cleanup:src/Panel.tsx']);
  });
  it('QUIET: the same three listeners on an element the function queried', () => {
    const src = ['export function initThing() {', "  const elModal = document.querySelector('.modal');", "  elModal.addEventListener('click', a);", "  elModal.addEventListener('keydown', b);", "  elModal.addEventListener('focus', c);", '}'].join('\n');
    assert.deepStrictEqual(fires(src), []);
  });
  it('QUIET: listeners on a callback parameter and on a call-result / optional-chain element', () => {
    const src = ['export function initThing() {', "  queryElems(document, '.btn', (btn) => btn.addEventListener('click', a));", "  document.querySelector('#a')!.addEventListener('change', b);", "  document.querySelector('#b')?.addEventListener('input', c);", '}'].join('\n');
    assert.deepStrictEqual(fires(src), []);
  });
  it('QUIET: listeners on the loop variable of `for (const el of els)`', () => {
    const src = ['export function initThing() {', "  for (const el of document.querySelectorAll('.b')) {", "    el.addEventListener('click', a);", "    el.addEventListener('keydown', b);", "    el.addEventListener('focus', c);", '  }', '}'].join('\n');
    assert.deepStrictEqual(fires(src), []);
  });
  it('QUIET: a shared worker\'s own scope (self.onconnect) is not a page', () => {
    const src = ["self.addEventListener('connect', a);", "self.addEventListener('error', b);", "self.addEventListener('message', c);", 'self.onconnect = () => {};'].join('\n');
    assert.deepStrictEqual(run({ 'src/user.sharedworker.ts': 'export function boot() {\n' + src + '\n}' }), []);
  });
  it('FIRE: the same three `self` listeners in a page script that is not a worker', () => {
    const src = ['export function boot() {', "  self.addEventListener('online', a);", "  self.addEventListener('offline', b);", "  self.addEventListener('resize', c);", '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/page.ts': src, 'src/caller.js': "import { boot } from './page.js'; document.addEventListener('turbo:load', () => boot());" }), ['perf:event-cleanup:src/page.ts']);
  });
  it('QUIET: a component\'s own element (`this.el`) goes with the instance (go-gitea ComboMarkdownEditor.ts)', () => {
    const src = ['export class W {', '  mount() {', "    this.el.addEventListener('click', a);", "    this.el.addEventListener('keydown', b);", "    this.el.addEventListener('focus', c);", '  }', '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/W.js': src }), []);
  });
  it('FIRE: the same member built with `new WebSocket` and never closed is the leak', () => {
    const src = ['export class W {', '  mount() {', '    this.sock = new WebSocket(url);', "    this.sock.addEventListener('open', a);", "    this.sock.addEventListener('message', b);", "    this.sock.addEventListener('error', c);", '  }', '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/W.js': src }), ['perf:event-cleanup:src/W.js']);
  });
  it('QUIET: a Worker built once at module level (go-gitea worker.ts shape)', () => {
    const src = ["const sharedWorker = new SharedWorker('/w.js');", 'export function initWorker() {', "  sharedWorker.addEventListener('error', a);", "  sharedWorker.port.addEventListener('messageerror', b);", "  sharedWorker.port.addEventListener('message', c);", '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/worker.ts': src }), []);
  });
  it('FIRE: a `new Worker` built per call and never terminated', () => {
    const src = ['export function initWorker() {', "  const w = new Worker('/w.js');", "  w.addEventListener('error', a);", "  w.addEventListener('messageerror', b);", "  w.addEventListener('message', c);", '}'].join('\n');
    assert.deepStrictEqual(run({ 'src/worker.ts': src }), ['perf:event-cleanup:src/worker.ts']);
  });


});

describe('perf:event-cleanup — GT-F.263 review: an alias of a page-lifetime target is still the target', () => {
  const caller = { 'src/caller.js': "import { init } from './t.js'; document.addEventListener('turbo:load', () => init());" };
  const three = (r) => [`  ${r}.addEventListener('a', x);`, `  ${r}.addEventListener('b', y);`, `  ${r}.addEventListener('c', z);`].join('\n');
  const inInit = (pre, r, sig = '') => `export function init(${sig}) {\n${pre}\n${three(r)}\n}`;
  const FIRE = {
    'const w = window': inInit('  const w = window;', 'w'),
    'const d = document': inInit('  const d = document;', 'd'),
    'const b = document.body': inInit('  const b = document.body;', 'b'),
    'documentElement': inInit('  const b = document.documentElement;', 'b'),
    'default parameter init(w = window)': inInit('', 'w', 'w = window'),
    'this.w = window': `export class K { constructor() { this.w = window; } m() {\n${three('this.w')}\n} }\nconst k = new K();\nbutton.addEventListener("click", () => k.m());`,
    'el.ownerDocument': inInit('  const d = el.ownerDocument;', 'd', 'el'),
    'document.defaultView': inInit('  const w = document.defaultView;', 'w'),
    '(window as any)': `export function init() {\n${three('(window as any)')}\n}`,
    '(window)': `export function init() {\n${three('(window)')}\n}`,
    'window?.': `export function init() {\n${three('window?')}\n}`,
    'getDoc() (unresolvable call)': `export function init() {\n${three('getDoc()')}\n}`,
    "querySelector('body')": inInit("  const el = document.querySelector('body');", 'el'),
    "querySelector('html')": inInit("  const el = document.querySelector('html');", 'el'),
    "querySelector('#app')": inInit("  const el = document.querySelector('#app');", 'el'),
    'window.matchMedia(...)': inInit("  const m = window.matchMedia('(x)');", 'm'),
    'an imported binding (unresolvable)': `import { bus } from './bus.js';\nexport function init() {\n${three('bus')}\n}`,
  };
  for (const [label, src] of Object.entries(FIRE)) {
    it(`FIRE: ${label}`, () => {
      assert.deepStrictEqual(run({ 'src/t.js': src, ...caller }), ['perf:event-cleanup:src/t.js']);
    });
  }
  it('QUIET beside them: the same init on an element it was handed / queried', () => {
    assert.deepStrictEqual(run({ 'src/t.js': inInit('', 'el', 'el'), ...caller }), []);
    assert.deepStrictEqual(run({ 'src/t.js': inInit("  const el = document.querySelector('.panel');", 'el'), ...caller }), []);
  });
  it('FIRE: the ORIGINAL django DateTimeShortcuts shape (one looked-up link plus two document listeners per formset row)', () => {
    const W = ['"use strict";', '{', '    const Shortcuts = {', '        init: function () {', '            for (const inp of document.getElementsByTagName("input")) {', '                Shortcuts.addClock(inp);', '            }', '        },', '        addClock: function (inp) {', '            const link = document.getElementById(inp.id + "_link");', '            link.addEventListener("click", open);', '            document.addEventListener("keyup", function (e) { if (e.key === "Escape") close(inp); });', '            document.addEventListener("keydown", function (e) { trap(inp, e); });', '        },', '    };', '    window.addEventListener("load", Shortcuts.init);', '    window.Shortcuts = Shortcuts;', '}'].join('\n');
    const R = '"use strict";\n{\n    function onAdded() {\n        Shortcuts.init();\n    }\n    document.addEventListener("formset:added", onAdded);\n}';
    assert.deepStrictEqual(run({ 'static/admin/js/DateTimeShortcuts.js': W, 'static/admin/js/inlines.js': R }), ['perf:event-cleanup:static/admin/js/DateTimeShortcuts.js']);
  });
  it('FIRE: a comment or string that mentions importScripts( does not make a page a worker', () => {
    const src = `export function init() {\n  // see importScripts( docs\n  const s = 'self.onconnect = x';\n${three('document')}\n}`;
    assert.deepStrictEqual(run({ 'src/t.js': src, ...caller }), ['perf:event-cleanup:src/t.js']);
  });
  it('FIRE: `const onconnect = 1` in a page is not a shared-worker entry point', () => {
    const src = `export function init() {\n  const onconnect = 1;\n${three('document')}\n}`;
    assert.deepStrictEqual(run({ 'src/t.js': src, ...caller }), ['perf:event-cleanup:src/t.js']);
  });
  it('QUIET: a real worker script (importScripts in code) listening on its own scope', () => {
    const src = `importScripts('/lib.js');\nexport function init() {\n${three('self')}\n}`;
    assert.deepStrictEqual(run({ 'src/t.js': src, ...caller }), []);
  });
});

describe('perf:event-cleanup — GT-F.263 review round 2: reassigned receivers, loop targets, refs, callers that pass a global', () => {
  const three = (r) => [`  ${r}.addEventListener('a', x);`, `  ${r}.addEventListener('b', y);`, `  ${r}.addEventListener('c', z);`].join('\n');
  const caller = { 'src/caller.js': "import { init } from './t.js'; document.addEventListener('turbo:load', () => init());" };
  const t = (src, files = caller) => run({ 'src/t.js': src, ...files });
  const FIRES = ['perf:event-cleanup:src/t.js'];

  it('FIRE: a parameter the body reassigns to document.body', () => {
    assert.deepStrictEqual(t(`export function init(el) {\n  el = document.body;\n${three('el')}\n}`), FIRES);
  });
  it('QUIET pair: a parameter reassigned to a queried element', () => {
    assert.deepStrictEqual(t(`export function init(el) {\n  el = document.querySelector('.panel');\n${three('el')}\n}`), []);
  });
  it('FIRE: a parameter reassigned to window in one branch', () => {
    assert.deepStrictEqual(t(`export function init(el) {\n  if (!el) el = window;\n${three('el')}\n}`), FIRES);
  });
  it('FIRE: for (const t of [window, document])', () => {
    assert.deepStrictEqual(t(`export function init() {\n  for (const t of [window, document]) {\n${three('t')}\n  }\n}`), FIRES);
  });
  it('FIRE: for (const t of targets) where targets is unknown', () => {
    assert.deepStrictEqual(t(`export function init() {\n  for (const t of targets) {\n${three('t')}\n  }\n}`), FIRES);
  });
  it('QUIET pair: for (const el of document.querySelectorAll(...)) and a const bound to it', () => {
    assert.deepStrictEqual(t(`export function init() {\n  for (const el of document.querySelectorAll('.b')) {\n${three('el')}\n  }\n}`), []);
    assert.deepStrictEqual(t(`export function init() {\n  const els = document.querySelectorAll('.b');\n  for (const el of els) {\n${three('el')}\n  }\n}`), []);
  });
  it('FIRE: `store.current` is not a ref', () => {
    assert.deepStrictEqual(t(`export function init() {\n  const w = store.current;\n${three('w')}\n}`), FIRES);
  });
  it('FIRE: a useRef that holds document.body', () => {
    assert.deepStrictEqual(t(`import { useRef, useEffect } from 'react';\nexport function P() {\n  const r = useRef(document.body);\n  useEffect(() => {\n    const n = r.current;\n${three('n')}\n  }, []);\n}`), FIRES);
  });
  it('QUIET pair: a useRef(null) node', () => {
    assert.deepStrictEqual(t(`import { useRef, useEffect } from 'react';\nexport function P() {\n  const r = useRef(null);\n  useEffect(() => {\n    const n = r.current;\n${three('n')}\n  }, []);\n}`), []);
  });
  const el3 = `export function init(el) {\n${three('el')}\n}`;
  it('FIRE: init(el) called with document.body from a turbo:load handler', () => {
    assert.deepStrictEqual(t(el3, { 'src/caller.js': "import { init } from './t.js'; document.addEventListener('turbo:load', () => init(document.body));" }), FIRES);
  });
  it('FIRE: init(el) called with window from a resize handler', () => {
    assert.deepStrictEqual(t(el3, { 'src/caller.js': "import { init } from './t.js'; window.addEventListener('resize', () => init(window));" }), FIRES);
  });
  it('QUIET: init(el) called with window once, from a load handler (page-init, no evidence it re-runs)', () => {
    assert.deepStrictEqual(t(el3, { 'src/caller.js': "import { init } from './t.js'; window.addEventListener('load', () => init(window));" }), []);
  });
  it('QUIET pair: init(el) called only with a queried element', () => {
    assert.deepStrictEqual(t(el3, { 'src/caller.js': "import { init } from './t.js'; document.addEventListener('turbo:load', () => init(document.querySelector('.panel')));" }), []);
  });
  it('QUIET pair: a name only a comment or a string passes a global to', () => {
    assert.deepStrictEqual(t(el3, { 'src/caller.js': "import { init } from './t.js';\n// init(document.body)\nconst s = 'init(window)';\ndocument.addEventListener('turbo:load', () => init(document.querySelector('.p')));" }), []);
  });
});

