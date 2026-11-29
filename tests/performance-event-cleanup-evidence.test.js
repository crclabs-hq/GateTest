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
  it('FIRES: a React function component registering window listeners in its render body', () => {
    const src = `import React from 'react';\nexport function Panel() {\n${THREE('window')}  return <div />;\n}\n`;
    assert.deepEqual(fired({ 'src/Panel.tsx': src }), HIT('src/Panel.tsx'));
  });
  it('FIRES: a custom hook registering outside an effect; QUIET: the same body in a non-React helper', () => {
    const hook = `import { useState } from 'react';\nexport function useKeys() {\n  const [k] = useState(0);\n${THREE('document')}  return k;\n}\n`;
    assert.deepEqual(fired({ 'src/useKeys.ts': hook }), HIT('src/useKeys.ts'));
    assert.deepEqual(fired({ 'src/Keys.js': `export function Keys() {\n${THREE('document')}}\n` }), []);
  });
  it('FIRES: listeners registered inside a request handler (once per request)', () => {
    const src = `app.get('/x', (req, res) => {\n${THREE('process')}  res.end();\n});\n`;
    assert.deepEqual(fired({ 'src/server.js': src }), HIT('src/server.js'));
    assert.deepEqual(fired({ 'src/server2.js': `router.post('/y', auth, function (req, res) {\n${THREE('process')}  res.end();\n});\n` }), HIT('src/server2.js'));
  });
  it('QUIET: route registration at startup that registers its listeners outside the handler', () => {
    const src = `${THREE('process').replace(/^ {2}/gm, '')}app.get('/x', (req, res) => res.end());\n`;
    assert.deepEqual(fired({ 'src/server3.js': src }), []);
  });
  it('FIRES: an exported setup called from a window resize handler elsewhere', () => {
    const t = `export function init(el) {\n${THREE('el')}}\n`;
    const c = "import { init } from './t.js'; window.addEventListener('resize', () => init(window));";
    assert.deepEqual(fired({ 'src/t.js': t, 'src/caller.js': c }), HIT('src/t.js'));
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
