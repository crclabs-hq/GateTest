'use strict';

// Holdout b (2026-11-25): perf:event-cleanup judged 0 true / 13 false positives (gitea, wagtail). The rule
// reports only when the file shows the registration repeating while its target lives on: a lifecycle or
// effect callback, a handler of a repeating event, a timer, a function called repeatedly or from a
// repeating caller. Page-init and module-init registrations are quiet. Each QUIET row sits beside the
// FIRES row that differs in the one fact the rule now reads.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const PerformanceModule = require('../src/modules/performance');

function fired(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-perf-ev-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), body);
    }
    const checks = [];
    new PerformanceModule()._checkMemoryLeakPatterns(root, { addCheck(n, passed) { checks.push({ n, passed }); } });
    return checks.filter((c) => !c.passed && c.n.startsWith('perf:event-cleanup:')).map((c) => c.n).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const THREE = (r) => `  ${r}.addEventListener('resize', a);\n  ${r}.addEventListener('scroll', b);\n  ${r}.addEventListener('keydown', c);\n`;
const HIT = (f) => [`perf:event-cleanup:${f}`];

describe('perf:event-cleanup needs evidence of a leak', () => {
  it('QUIET: gitea shape, an exported page-init function called once from the entry file', () => {
    const admin = `export function initAdminCommon() {\n${THREE("document.querySelector('#auth_type')")}}\n`;
    assert.deepEqual(fired({ 'web_src/js/features/admin/common.ts': admin, 'web_src/js/index.ts': "import { initAdminCommon } from './features/admin/common.ts';\ninitAdminCommon();\n" }), []);
  });
  it('FIRES: the same function called from a turbo:load handler (re-run on every visit)', () => {
    const admin = `export function initAdminCommon() {\n${THREE('window')}}\n`;
    const index = "import { initAdminCommon } from './features/admin/common.ts';\ndocument.addEventListener('turbo:load', () => initAdminCommon());\n";
    assert.deepEqual(fired({ 'web_src/js/features/admin/common.ts': admin, 'web_src/js/index.ts': index }), HIT('web_src/js/features/admin/common.ts'));
  });
  it('QUIET: module-init listeners at top level', () => {
    assert.deepEqual(fired({ 'src/boot.js': THREE('window').replace(/^ {2}/gm, '') }), []);
  });
  it('FIRES: React useEffect registering window listeners with no cleanup', () => {
    const src = `export function useViewport() {\n  useEffect(() => {\n${THREE('window')}  }, []);\n}\n`;
    assert.deepEqual(fired({ 'src/useViewport.ts': src }), HIT('src/useViewport.ts'));
  });
  it('QUIET: the same listeners in a plain exported function nothing here calls', () => {
    const src = `export function useViewport() {\n${THREE('window')}}\n`;
    assert.deepEqual(fired({ 'src/useViewport.ts': src }), []);
  });
  it('FIRES: Vue mounted() and custom element connectedCallback', () => {
    assert.deepEqual(fired({ 'src/a.js': `export default {\n  mounted() {\n${THREE('window')}  },\n};\n` }), HIT('src/a.js'));
    assert.deepEqual(fired({ 'src/b.js': `class X extends HTMLElement {\n  connectedCallback() {\n${THREE('document')}  }\n}\n` }), HIT('src/b.js'));
  });
  it('FIRES: a click handler that registers more global listeners on every click', () => {
    const src = `button.addEventListener('click', () => {\n${THREE('window')}});\n`;
    assert.deepEqual(fired({ 'src/c.js': src }), HIT('src/c.js'));
  });
  it('QUIET: the same listeners inside a load handler (one-shot)', () => {
    const src = `window.addEventListener('load', () => {\n${THREE('window')}});\n`;
    assert.deepEqual(fired({ 'src/d.js': src }), []);
  });
  it('FIRES: lazily initialised long-lived object listened on again by every call', () => {
    const src = 'let xhr;\nexport function poll() {\n  xhr = xhr || new XMLHttpRequest();\n  xhr.addEventListener("load", a); xhr.addEventListener("error", b); xhr.addEventListener("timeout", c);\n}\n';
    assert.deepEqual(fired({ 'src/e.js': src }), HIT('src/e.js'));
  });
  it('FIRES: a socket opened and never closed is its own proof, wherever it is listened on', () => {
    const src = 'const s = new WebSocket(u);\ns.addEventListener("open", a);\ns.addEventListener("message", b);\ns.addEventListener("close", c);\n';
    assert.deepEqual(fired({ 'src/f.js': src }), HIT('src/f.js'));
  });
});
