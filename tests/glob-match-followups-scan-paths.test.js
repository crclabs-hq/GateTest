'use strict';

// DOS-GLOB-2 seam 3: the `capped` flag of a compiled glob had no reader. An over-cap
// `paths.include` pattern silently narrowed the scan. scan-paths.js now exposes the
// pattern on `readPathFilter(...).notApplied`; matching semantics are unchanged.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { readPathFilter, pathInScope, compilePatterns } = require('../src/core/scan-paths');

const cfg = (paths) => ({ get: (k) => (k === 'paths' ? paths : undefined) });
const LONG = `${'a/'.repeat(600)}**`;

describe('scan-paths: over-cap patterns are surfaced, not silent', () => {
  it('an over-cap include is listed with its index and a message', () => {
    const f = readPathFilter(cfg({ include: ['src/**', LONG] }));
    assert.equal(f.notApplied.length, 1);
    assert.equal(f.notApplied[0].kind, 'include');
    assert.equal(f.notApplied[0].index, 2);
    assert.match(f.notApplied[0].message, /^paths\.include pattern 2 is longer than 1,024 characters and was not applied/);
    // semantics unchanged: the long include matches nothing, the normal one still works
    assert.equal(pathInScope(f, 'src/x.js'), true);
    assert.equal(pathInScope(f, 'other/x.js'), false);
  });
  it('an over-cap exclude is listed too (and keeps the files in scope, the safe direction)', () => {
    const f = readPathFilter(cfg({ exclude: [LONG] }));
    assert.equal(f.notApplied.length, 1);
    assert.equal(f.notApplied[0].kind, 'exclude');
    assert.match(f.notApplied[0].message, /stay in scope/);
    assert.equal(pathInScope(f, `${'a/'.repeat(600)}x`), true);
  });
  it('a bare over-cap directory is reported once, not once per compiled form', () => {
    const f = readPathFilter(cfg({ include: ['d'.repeat(1100)] }));
    assert.equal(f.notApplied.length, 1);
  });
  it('control: ordinary patterns, and one exactly at the cap, report nothing', () => {
    assert.deepEqual(readPathFilter(cfg({ include: ['src/**'], exclude: ['**/fixtures/**', 'dist'] })).notApplied, []);
    assert.deepEqual(readPathFilter(cfg({ include: [`${'a'.repeat(1021)}/**`] })).notApplied, []);
  });
  it('compilePatterns without a report sink behaves as before (links.js reads .capped itself)', () => {
    const out = compilePatterns([LONG, 'src/**']);
    assert.equal(out.length, 2);
    assert.equal(out[0].capped, true);
    assert.equal(out[1].capped, false);
  });
});
