'use strict';
/**
 * Gluecron #19550, MCP formatters: a requested module that did not run is
 * never part of a PASSED verdict, on EVERY tool that reports a run
 * (run_module, scan_local full and compact), and a licensed module that did
 * not run is listed with its reason even when the headline is BLOCKED.
 * Control pairs: a module that really passes still says PASSED; the entitled
 * run finds the slop.
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const FP = require('../src/core/licensed-modules');

const SLOPPY = [
  '// TODO: fix',
  'export default () => <div><h1>Unlock Your Potential with Seamless Solutions</h1>',
  '<p>Lorem ipsum dolor sit amet</p><button onClick={() => {}}>Go</button></div>;',
  '',
].join('\n');

function project(source, file, config) {
  const root = makeTempDir('gt-mcp-19550-');
  fs.writeFileSync(path.join(root, 'package.json'), '{"name":"x","version":"1.0.0"}\n');
  fs.writeFileSync(path.join(root, file), source);
  if (config) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify(config));
  return root;
}

let prevKey;
let prevTel;
before(() => {
  prevKey = process.env.GATETEST_API_KEY; delete process.env.GATETEST_API_KEY;
  prevTel = process.env.GATETEST_NO_TELEMETRY; process.env.GATETEST_NO_TELEMETRY = '1';
});
after(() => {
  if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey;
  if (prevTel === undefined) delete process.env.GATETEST_NO_TELEMETRY; else process.env.GATETEST_NO_TELEMETRY = prevTel;
});

const load = () => import('../bin/gatetest-mcp.mjs');

describe('MCP: (a)/(b) one module', () => {
  it('(a) run_module noSlop without a key is not checked, never PASSED', async () => {
    const { handleRunModule } = await load();
    const r = await handleRunModule({ module: 'noSlop', path: project(SLOPPY, 'App.jsx') });
    assert.strictEqual(r.isError, true);
    assert.match(r.content[0].text, /NOT CHECKED/);
    assert.doesNotMatch(r.content[0].text, /✅|PASSED|Passed \(/);
  });

  it('(b) control: a module that really passes says PASSED and lists it', async () => {
    const { handleRunModule } = await load();
    const r = await handleRunModule({ module: 'syntax', path: project('module.exports = 1;\n', 'a.js') });
    assert.notStrictEqual(r.isError, true);
    assert.match(r.content[0].text, /✅ PASSED/);
    assert.match(r.content[0].text, /Passed \(1 module\)/);
    assert.doesNotMatch(r.content[0].text, /NOT CHECKED/);
  });
});

describe('MCP: (c)/(d) scan_local with a mix', () => {
  it('(c/d) explicit modules [noSlop, syntax]: not checked overall, syntax still listed as passed', async () => {
    const { handleScanLocal } = await load();
    const r = await handleScanLocal({ path: project(SLOPPY, 'App.jsx'), modules: ['noSlop', 'syntax'], format: 'full' });
    const text = r.content[0].text;
    assert.strictEqual(r.isError, true);
    assert.strictEqual(r.status, 'not_checked');
    assert.match(text, /NOT CHECKED/);
    assert.doesNotMatch(text, /✅ PASSED/);
    assert.match(text, /Passed \(1 module\)\n`syntax`/);
    assert.match(text, /`noSlop` — .*GateTest key/);
  });

  it('(d) compact format says not checked with the module and reason', async () => {
    const { handleScanLocal } = await load();
    const r = await handleScanLocal({ path: project(SLOPPY, 'App.jsx'), modules: ['noSlop'] });
    const text = r.content[0].text;
    assert.strictEqual(r.isError, true);
    assert.match(text, /^GateTest NOT_CHECKED/);
    assert.match(text, /noSlop \(.*GateTest key/);
    assert.doesNotMatch(text, /NOT CHECKED: none reported/);
  });

  it('(d) suite no-slop with findings elsewhere still lists noSlop as not checked under a BLOCKED headline', async () => {
    const { handleScanLocal } = await load();
    const r = await handleScanLocal({ path: project(SLOPPY, 'App.jsx'), suite: 'no-slop', format: 'full' });
    assert.match(r.content[0].text, /licensed module\(s\) did not run/);
    assert.match(r.content[0].text, /`noSlop` — .*GateTest key/);
  });

  it('control: explicit modules that all pass stay PASSED, no error flag', async () => {
    const { handleScanLocal } = await load();
    const r = await handleScanLocal({ path: project('module.exports = 1;\n', 'a.js'), modules: ['syntax'], format: 'full' });
    assert.notStrictEqual(r.isError, true);
    assert.match(r.content[0].text, /✅ PASSED/);
  });

  it('control: entitled, the explicit list runs noSlop and finds the slop', async (t) => {
    FP.grantFirstParty();
    t.after(() => FP._revokeFirstParty());
    const { handleScanLocal } = await load();
    const r = await handleScanLocal({ path: project(SLOPPY, 'App.jsx'), modules: ['noSlop', 'syntax'], format: 'full' });
    assert.notStrictEqual(r.isError, true);
    assert.doesNotMatch(r.content[0].text, /NOT CHECKED/);
    assert.match(r.content[0].text, /noSlop:/);
  });
});
