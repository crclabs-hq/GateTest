'use strict';
/**
 * RULES-LANG item 6: undefinedRef checks ONE use shape (`{ key: name }`), and
 * says so. Reading call position and argument position was built and measured
 * on 2026-11-13: 0 new findings on this repo and on known-good, but 223 over
 * 681 third-party packages (scope the flat harvest does not model), so it did
 * not ship. This file pins (1) the boundary, so the header and the behaviour
 * cannot drift apart again, and (2) the four scope gaps that measurement found
 * in the harvest, each as a control pair on the shape that IS checked: the
 * binding the old harvest lost stays quiet, an undeclared name beside it fires.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const UndefinedRefModule = require('../src/modules/undefined-ref');

let tmp;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-uref-lang-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

async function flagged(files) {
  for (const [rel, text] of Object.entries(files)) {
    const full = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
  }
  const checks = [];
  await new UndefinedRefModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: tmp });
  return checks.filter((c) => c.p === false).map((c) => c.n.split(':')[1]);
}

describe('undefinedRef — what is checked', () => {
  it('fires: an undeclared name as an object-property value (the shape that is checked)', async () => {
    assert.deepEqual(await flagged({ 'src/a.ts': 'export const cfg = { resolver: resolveTenantCapForHotPath };\n' }), ['resolveTenantCapForHotPath']);
  });
  it('boundary: call position and argument position are not checked (header says so)', async () => {
    assert.deepEqual(await flagged({ 'src/a.ts': 'export const t = buildTrackingApp(3);\nuse(createBuilderPublicApiApp());\nuse(authMiddleware, 1);\n' }), []);
  });
  it('the header states the boundary', () => {
    const header = fs.readFileSync(require.resolve('../src/modules/undefined-ref'), 'utf8').slice(0, 3000);
    assert.match(header, /Find ONE use shape/);
    assert.match(header, /NOT checked/);
  });
});

describe('undefinedRef — scope the harvest used to lose (control pairs)', () => {
  it('a `:` inside a DEFAULT value is not a rename', async () => {
    const src = (value) => `function box({ legacy, adapterOpts = { atomic: true } } = {}) { return { opts: ${value} }; }\n`;
    assert.deepEqual(await flagged({ 'src/a.js': src('adapterOpts') }), []);
    assert.deepEqual(await flagged({ 'src/b.js': src('missingAdapterOpts') }), ['missingAdapterOpts']);
  });
  it('`const{` with no space still declares its bindings', async () => {
    assert.deepEqual(await flagged({ 'src/a.ts': 'const{ handleUsageRequest } = require("./ledger");\nexport const r = { run: handleUsageRequest };\n' }), []);
    assert.deepEqual(await flagged({ 'src/b.ts': 'const{ somethingElse } = require("./ledger");\nexport const r = { run: handleUsageRequest };\n' }), ['handleUsageRequest']);
  });
  it('a regex literal inside a template hole does not hide the parameters after it', async () => {
    // davenroe JournalEntries.jsx:133 — the raw paren walk read the `"` of `/"/g` as a string.
    const src = (value) => 'const esc = (v) => `"${String(v).replace(/"/g, \'""\')}"`;\n'
      + `const save = async (postAfterSave = false) => ({ flag: ${value} });\n`;
    assert.deepEqual(await flagged({ 'src/a.jsx': src('postAfterSave') }), []);
    assert.deepEqual(await flagged({ 'src/b.jsx': src('postBeforeSave') }), ['postBeforeSave']);
  });
  it('`export default async function name` declares name', async () => {
    const src = (value) => `export default async function defaultHandler(req) { return req; }\nexport const r = { h: ${value} };\n`;
    assert.deepEqual(await flagged({ 'src/a.js': src('defaultHandler') }), []);
    assert.deepEqual(await flagged({ 'src/b.js': src('otherHandlerName') }), ['otherHandlerName']);
  });
  it('quiet: the suppression comment', async () => {
    assert.deepEqual(await flagged({ 'src/a.ts': '// undefined-ref-ok\nexport const cfg = { resolver: resolveTenantCapForHotPath };\n' }), []);
  });
});
