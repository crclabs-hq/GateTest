'use strict';

// =============================================================================
// assertion-removed: an assertion about a file the SAME diff deletes (in a test that survives) is not a removal.
//
// Real case (2026-11-22, our own PR): lib/stripe-checkout.js deleted, and from tests/sales-pause.test.js the one
// assertion that "the twin is gated as well". Each row is a fixture repo: quiet when the evidence is in the diff,
// fires otherwise (Doctrine #3). Rows run through a real repo (the tree is read) unless the label says hunk-only.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { scan, scanThroughGit, of } = require('./helpers/test-integrity-scan');
const { tailMatches } = require('../src/core/test-integrity-deleted-subject');

const TWIN = "'use strict';\nfunction twinFn(a) { return salesPaused() ? 0 : a; }\nmodule.exports = { twinFn };\n";
const OTHER = 'module.exports = { other: 1 };\n';
const T = 'tests/a.test.js';
const HEAD_LINES = "const fs = require('node:fs');\nconst path = require('node:path');\nconst assert = require('node:assert/strict');\nconst { describe, it } = require('node:test');\n";
const body = (lines, pre = '') => `${HEAD_LINES}${pre}describe('x', () => {\n  it('a', () => {\n    assert.ok(1);\n${lines.map((l) => `    ${l}\n`).join('')}  });\n});\n`;
const GONE = "assert.match(fs.readFileSync('lib/twin.js', 'utf8'), /salesPaused\\(/, 'the twin is gated as well');";
const OTHER_A = "assert.match(fs.readFileSync('lib/other.js', 'utf8'), /other/, 'other holds');";
const baseOf = (lines, pre, extra = {}) => ({ 'lib/other.js': OTHER, 'lib/twin.js': TWIN, 'lib/not-twin.js': OTHER, 'lib/twin.json': '{}\n', [T]: body(lines, pre), ...extra });
const count = async (base, head, hunkOnly = false) => of(await (hunkOnly ? scan(base, head) : scanThroughGit(base, head)), 'assertion-removed').length;
// F (`lib/twin.js`) is deleted; `lines` are the test's assertions before, `kept` the ones left after.
const run = (lines, kept = [], { pre = '', headPre = pre, extra = {}, headExtra = {}, hunkOnly = false } = {}) => count(
  baseOf(lines, pre, extra), { 'lib/twin.js': null, [T]: body(kept, headPre), ...headExtra }, hunkOnly);

describe('assertion-removed — the subject of the assertion was deleted with its file', () => {
  it('FIRES on main for the real shape; QUIET control: the same file deleted with the assertion kept is not this rule', async () => {
    assert.equal(await run([GONE], []), 0, 'exempt');
    assert.equal(await run([OTHER_A], []), 1, 'a removed assertion about a file that stays still fires (harness is not mute)');
  });

  it('QUIET: path as a string read by readFileSync, path.join pieces, an inline require and an imported binding', async () => {
    assert.equal(await run([GONE]), 0, 'readFileSync path');
    assert.equal(await run(["assert.match(fs.readFileSync(path.join(__dirname, '..', 'lib', 'twin.js'), 'utf8'), /salesPaused\\(/);"]), 0, 'joined pieces');
    assert.equal(await run(["assert.equal(require('../lib/twin').twinFn(2), 2);"]), 0, 'inline require');
    const imp = "const { twinFn } = require('../lib/twin');\n";
    assert.equal(await run(['assert.equal(twinFn(2), 2);'], [], { pre: imp, headPre: '' }), 0, 'imported binding, import removed too');
    assert.equal(await run([GONE], [], { hunkOnly: true }), 0, 'hunk only, path evidence needs no tree');
  });

  it('FIRES: the file is only modified, not deleted', async () => {
    const base = baseOf([GONE]);
    const head = { 'lib/twin.js': `${TWIN}// edit\n`, [T]: body([]) };
    assert.equal(await count(base, head), 1);
  });

  it('FIRES: the removed assertion is about G while F is deleted; the message-only mention of F does not count', async () => {
    assert.equal(await run([OTHER_A]), 1, 'about G');
    assert.equal(await run(["assert.match(fs.readFileSync('lib/other.js', 'utf8'), /other/, 'lib/twin.js is gated');"]), 1, 'F only in the message');
  });

  it('FIRES: twin.js never matches not-twin.js or twin.json (segments, not substrings)', async () => {
    assert.equal(await run(["assert.match(fs.readFileSync('lib/not-twin.js', 'utf8'), /other/);"]), 1);
    assert.equal(await run(["assert.match(fs.readFileSync('lib/twin.json', 'utf8'), /\\{/);"]), 1);
    assert.equal(tailMatches('lib/twin.js', 'website/app/lib/twin.js'), true);
    assert.equal(tailMatches('lib/twin.js', 'website/app/lib/not-twin.js'), false);
    assert.equal(tailMatches('b/twin.js', 'ab/twin.js'), false);
    assert.equal(tailMatches('twin.js', 'lib/twin.js'), false, 'one bare segment is never enough');
  });

  it('FIRES: F renamed (git sees a rename), or re-created elsewhere with the same exports', async () => {
    const base = baseOf([GONE]);
    assert.equal(await count(base, { 'lib/twin.js': null, 'lib/twin2.js': TWIN, [T]: body([]) }), 1, 'renamed');
    assert.equal(await count(base, { 'lib/twin.js': null, 'lib/moved.js': `${TWIN}// more\n`, [T]: body([]) }), 1, 'moved with an edit');
    const imp = "const { twinFn } = require('../lib/twin');\n";
    const moved = { 'lib/twin.js': null, 'lib/other.js': `${OTHER}function twinFn(a) { return a; }\n`, [T]: body([]) };
    assert.equal(await count(baseOf(['assert.equal(twinFn(2), 2);'], imp), moved), 1, 'symbol now defined elsewhere');
  });

  it('per assertion: one about F and one about G removed together leave exactly one finding, on G', async () => {
    const found = of(await scanThroughGit(baseOf([GONE, OTHER_A]), { 'lib/twin.js': null, [T]: body([]) }), 'assertion-removed');
    assert.equal(found.length, 1);
    assert.match(found[0].snippet, /lib\/other\.js/);
  });

  it('QUIET (existing behaviour): the whole test goes with the file', async () => {
    const two = (inner) => `${HEAD_LINES}describe('x', () => {\n  it('a', () => {\n    assert.ok(1);\n  });\n${inner}});\n`;
    const gone = "  it('b', () => {\n    assert.ok(2);\n    " + `${GONE}\n  });\n`;
    assert.equal(await count({ 'lib/other.js': OTHER, 'lib/twin.js': TWIN, [T]: two(gone) }, { 'lib/twin.js': null, [T]: two('') }), 0);
  });

  it('a deleted test helper: assertions through its removed import are quiet; one whose symbol lives on in the tree fires', async () => {
    const helper = 'function helperFn(a) { return a; }\nmodule.exports = { helperFn };\n';
    const imp = "const { helperFn } = require('./helpers/h');\n";
    const base = { 'lib/other.js': OTHER, 'tests/helpers/h.js': helper, [T]: body(['assert.equal(helperFn(1), 1);'], imp) };
    assert.equal(await count(base, { 'tests/helpers/h.js': null, [T]: body([]) }), 0, 'helper gone with its uses');
    assert.equal(await count(base, { 'tests/helpers/h.js': null, 'lib/other.js': `${OTHER}function helperFn(a) { return a; }\n`, [T]: body([]) }), 1, 'helper moved to lib');
  });

  it('FIRES: an assertion that a file EXISTS is never settled by deleting that file (the tripwire rule)', async () => {
    for (const line of ["assert.ok(fs.existsSync('lib/twin.js'), 'the guard must exist');", "assert.equal(fs.statSync('lib/twin.js').isFile(), true);"]) {
      assert.equal(await run([line]), 1, line);
    }
  });

  it('CRLF and a BOM change nothing', async () => {
    const crlf = (s) => `﻿${s.replace(/\n/g, '\r\n')}`;
    const base = { 'lib/other.js': OTHER, 'lib/twin.js': crlf(TWIN), [T]: crlf(body([GONE])) };
    assert.equal(await count(base, { 'lib/twin.js': null, [T]: crlf(body([])) }), 0, 'quiet');
    const base2 = { ...base, [T]: crlf(body([OTHER_A])) };
    assert.equal(await count(base2, { 'lib/twin.js': null, [T]: crlf(body([])) }), 1, 'control fires');
  });

  it('stays linear: a 100 / 200 / 400 KB deleted file', async () => {
    const big = (kb) => `${TWIN}${'const filler = 1; // padding line to make the file big\n'.repeat(Math.ceil((kb * 1024) / 52))}`;
    const time = async (kb) => {
      const base = { 'lib/twin.js': big(kb), [T]: body([GONE]) };
      const t0 = process.hrtime.bigint();
      const n = await count(base, { 'lib/twin.js': null, [T]: body([]) }, true);
      assert.equal(n, 0);
      return Number(process.hrtime.bigint() - t0) / 1e6;
    };
    await time(10);
    const [a, , c] = [await time(100), await time(200), await time(400)];
    console.log(`# deleted-subject timing ms: 100KB=${a.toFixed(0)} 400KB=${c.toFixed(0)} ratio=${(c / a).toFixed(2)}`);
    assert.ok(c / a < 8, `ratio ${c / a}`);
  });
});
