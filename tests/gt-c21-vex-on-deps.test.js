'use strict';

// GT-C.21: every dependency finding carries a VEX reachability state; only
// call-graph proof of absence (never "unknown") demotes a blocker to advisory.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { analyseProject, gateSeverity } = require('../src/core/dependency-reachability');

function project(files) {
  const dir = makeTempDir('gt-c21-');
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'app', dependencies: { 'demo-util': '1.0.0' } }));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return dir;
}
const audit = (extra = {}) => ({
  vulnerabilities: { 'demo-util': { name: 'demo-util', severity: 'high', isDirect: true, via: [], effects: [], range: '<2.0.0', fixAvailable: true, affectedSymbols: ['merge'], ...extra } },
});
const run = (files, a = audit()) => {
  const dir = project(files);
  try { return analyseProject(a, dir).items[0]; } finally { removeTempDir(dir); }
};

describe('GT-C.21 VEX reachability on dependency findings', () => {
  it('positive control: vulnerable function imported and called -> affected, blocking', () => {
    const it0 = run({ 'src/a.js': "import { merge } from 'demo-util';\nexport const f = (a, b) => merge(a, b);\n" });
    assert.equal(it0.vex.state, 'affected');
    assert.match(it0.vex.evidence, /merge/);
    assert.equal(it0.class, 'reachable');
    assert.equal(gateSeverity(it0), 'error');
  });

  it('control pair: package imported but vulnerable function never reached -> not_affected, advisory with evidence', () => {
    const it0 = run({ 'src/a.js': "import { pick } from 'demo-util';\nexport const f = (a) => pick(a);\n" });
    assert.equal(it0.vex.state, 'not_affected');
    assert.match(it0.vex.evidence, /none of the vulnerable symbol/);
    assert.equal(it0.class, 'not-affected');
    assert.equal(gateSeverity(it0), 'warning');
    assert.match(it0.reason, /VEX not_affected/);
  });

  it('unparseable code -> not_checked, still blocking (unknown is never not_affected)', () => {
    const it0 = run({ 'src/a.js': "import { pick } from 'demo-util';\nexport const f = (a) => pick(a);\n", 'src/broken.js': 'import {{{ ===\n' });
    assert.equal(it0.vex.state, 'not_checked');
    assert.equal(it0.class, 'reachable');
    assert.equal(gateSeverity(it0), 'error');
  });

  it('package called but advisory names no symbols -> affected, not demoted', () => {
    const it0 = run({ 'src/a.js': "import { pick } from 'demo-util';\nexport const f = (a) => pick(a);\n" }, audit({ affectedSymbols: undefined }));
    assert.equal(it0.vex.state, 'affected');
    assert.equal(gateSeverity(it0), 'error');
  });

  it('side-effect import with no call and no symbols -> not_checked, not demoted', () => {
    const it0 = run({ 'src/a.js': "import 'demo-util';\n" }, audit({ affectedSymbols: undefined }));
    assert.equal(it0.vex.state, 'not_checked');
    assert.equal(gateSeverity(it0), 'error');
  });

  it('never imported -> not_affected with evidence, advisory', () => {
    const it0 = run({ 'src/a.js': 'export const x = 1;\n' });
    assert.equal(it0.vex.state, 'not_affected');
    assert.equal(it0.class, 'installed-unused');
    assert.equal(gateSeverity(it0), 'warning');
  });
});
