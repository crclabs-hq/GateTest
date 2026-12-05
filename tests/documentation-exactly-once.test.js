'use strict';
// documentation:exactly-once. Shape taken from a real defect (issue 21430,
// item 6): a status document carried five banner blocks after merges; the gate
// read the first. BEFORE fires and lists every line; AFTER is quiet. Entries
// are plain strings (startsWith / contains / equals): no regular expression is
// ever compiled from repository config.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DocumentationModule = require('../src/modules/documentation');
// CPU time of this thread, not the wall clock: a busy box stretches wall time (263 ms measured for work that costs ~17 ms of CPU) and
// takes nothing off the CPU the thread is charged. The regression these two guard (a scan that is quadratic in the literal or reads the
// file once per entry) costs seconds of CPU (a planted O(n x m) match: 3.8 s), so the bounds keep their margin on both sides.
const { cpuClock } = require('./helpers/bounded-work');
const { assertGrowsLinearly, HANG_GUARD_MS } = require('./helpers/growth-guard');

const BANNER = '> **GROUND TRUTH (measured at T):** the service serves commit abc.';
const BEFORE = ['# Status', '', BANNER, '', 'notes', BANNER.replace('abc', 'def'), 'more', BANNER, '', BANNER, '', BANNER, 'end', ''].join('\n');
const AFTER = ['# Status', '', BANNER, '', 'notes', 'more', 'end', ''].join('\n');
const KEY = '> **GROUND TRUTH';

async function runIn(root, exactlyOnce) {
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
  if (!fs.existsSync(path.join(root, 'README.md'))) fs.writeFileSync(path.join(root, 'README.md'), '# R\n');
  const checks = [];
  const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  const config = { projectRoot: root, modules: { documentation: exactlyOnce === undefined ? {} : { exactlyOnce } } };
  await new DocumentationModule().run(result, config);
  return checks.filter((c) => c.name.startsWith('documentation:exactly-once:') || (c.notChecked && /exactlyOnce/.test(c.message || '')));
}
async function run(files, exactlyOnce) {
  const root = makeTempDir('gt-eo-');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return runIn(root, exactlyOnce);
}
const sw = (startsWith, file = 'S.md', label = 'banner') => ({ file, startsWith, label });

describe('exactly-once: FIRES', () => {
  it('five banner lines, all listed (before fixture)', async () => {
    const [c] = await run({ 'S.md': BEFORE }, [sw(KEY)]);
    assert.strictEqual(c.passed, false);
    assert.strictEqual(c.severity, 'error');
    assert.match(c.message, /5 lines match.*: 3, 6, 8, 10, 12/);
  });
  it('zero matches: the marker is missing', async () => {
    const [c] = await run({ 'S.md': AFTER }, [sw('NOPE')]);
    assert.strictEqual(c.passed, false);
    assert.match(c.message, /missing/);
  });
  it('matches only inside a closed fence count as zero', async () => {
    const [c] = await run({ 'S.md': '# S\n```\n' + BANNER + '\n```\n' }, [sw(KEY)]);
    assert.strictEqual(c.passed, false);
    assert.match(c.message, /missing/);
  });
  it('an unclosed fence is not a fence: the lines after it count', async () => {
    const [c] = await run({ 'S.md': '# S\n```\n' + BANNER + '\n' }, [sw(KEY)]);
    assert.strictEqual(c.passed, true);
  });
  it('contains and equals work; leading whitespace is significant, trailing is not', async () => {
    const [a, b, c, d] = await run({ 'S.md': '  indented line  \nplain\n' }, [
      { file: 'S.md', contains: 'dent' }, { file: 'S.md', equals: 'plain' },
      { file: 'S.md', startsWith: 'indented' }, { file: 'S.md', equals: '  indented line' }]);
    assert.deepStrictEqual([a.passed, b.passed, c.passed, d.passed], [true, true, false, true]);
  });
  it('two entries for one file are judged alone with distinct, stable ids', async () => {
    const r = await run({ 'S.md': BEFORE + '\nTAIL one\n' }, [sw(KEY), sw('TAIL')]);
    assert.strictEqual(r.length, 2);
    assert.strictEqual(r[0].passed, false);
    assert.strictEqual(r[1].passed, true);
    assert.deepStrictEqual(r.map((c) => c.name), ['documentation:exactly-once:S.md:1', 'documentation:exactly-once:S.md:2']);
  });
});

describe('exactly-once: QUIET / NOT CHECKED', () => {
  it('exactly one match passes (after fixture)', async () => {
    const [c] = await run({ 'S.md': AFTER }, [sw(KEY)]);
    assert.strictEqual(c.passed, true);
  });
  it('a banner quoted in a fenced example is not counted', async () => {
    const [c] = await run({ 'S.md': AFTER + '```\n' + BANNER + '\n```\n' }, [sw(KEY)]);
    assert.strictEqual(c.passed, true);
  });
  it('no configuration: silent', async () => {
    assert.deepStrictEqual(await run({ 'S.md': BEFORE }, undefined), []);
    assert.deepStrictEqual(await run({ 'S.md': BEFORE }, []), []);
  });
  it('the old pattern key, none, or several of the three keys is NOT CHECKED', async () => {
    const bad = [{ file: 'S.md', pattern: '^x' }, { file: 'S.md' }, { file: 'S.md', startsWith: 'a', contains: 'b' },
      { file: 'S.md', startsWith: '' }, { file: 'S.md', startsWith: 'a'.repeat(301) }, { file: 'S.md', startsWith: 5 }];
    const r = await run({ 'S.md': AFTER }, bad);
    assert.strictEqual(r.length, bad.length);
    for (const c of r) { assert.strictEqual(c.notChecked, true); assert.notStrictEqual(c.passed, true); }
    assert.match(r[0].message, /use startsWith, contains or equals/);
    assert.match(r[1].message, /use startsWith, contains or equals/);
    assert.match(r[2].message, /use startsWith, contains or equals/);
  });
  it('a regex-looking literal is compared as text, never compiled', async () => {
    const [c] = await run({ 'S.md': 'aaaa\n(a|a)*$\n' }, [{ file: 'S.md', equals: '(a|a)*$' }]);
    assert.strictEqual(c.passed, true);
  });
  it('a missing file or a traversal that leaves the repo is NOT CHECKED', async () => {
    for (const f of ['gone.md', '../outside.md', '/etc/hosts']) {
      const [c] = await run({}, [sw('x', f)]);
      assert.strictEqual(c.notChecked, true, f);
    }
  });
  it('a symlink that resolves outside the repository is NOT CHECKED (no content-match oracle)', async (t) => {
    const outside = makeTempDir('gt-eo-out-');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'TOP SECRET line\n');
    const root = makeTempDir('gt-eo-root-');
    fs.mkdirSync(path.join(root, 'docs'));
    try { fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'docs', 'link.md')); } catch (e) { t.skip(`cannot create symlinks here: ${e.code}`); return; }
    const [c] = await runIn(root, [{ file: 'docs/link.md', startsWith: 'TOP SECRET' }]);
    assert.strictEqual(c.notChecked, true);
    assert.match(c.message, /missing, unreadable or outside the repository/);
    assert.doesNotMatch(c.message, /SECRET line/);
  });
  it('an outside path that exists and one that does not give the same reason (no existence oracle)', async (t) => {
    const outside = makeTempDir('gt-eo-out-');
    fs.writeFileSync(path.join(outside, 'present.txt'), 'x\n');
    const root = makeTempDir('gt-eo-root-');
    try {
      fs.symlinkSync(path.join(outside, 'present.txt'), path.join(root, 'a.md'));
      fs.symlinkSync(path.join(outside, 'absent.txt'), path.join(root, 'b.md'));
    } catch (e) { t.skip(`cannot create symlinks here: ${e.code}`); return; }
    const files = ['a.md', 'b.md', '../present.txt', '../absent.txt', path.join(outside, 'present.txt'), path.join(outside, 'absent.txt')];
    const reasons = new Set();
    for (const f of files) {
      const [c] = await runIn(root, [sw('x', f)]);
      assert.strictEqual(c.notChecked, true, f);
      reasons.add(c.message.replace(f, '<file>'));
    }
    assert.strictEqual(reasons.size, 1, [...reasons].join(' | '));
  });
  it('a symlink to a file inside the repository is read', async (t) => {
    const root = makeTempDir('gt-eo-root-');
    fs.mkdirSync(path.join(root, 'docs'));
    fs.writeFileSync(path.join(root, 'docs', 'real.md'), BANNER + '\n');
    try { fs.symlinkSync(path.join(root, 'docs', 'real.md'), path.join(root, 'docs', 'link.md')); } catch (e) { t.skip(`cannot create symlinks here: ${e.code}`); return; }
    const [c] = await runIn(root, [sw(KEY, 'docs/link.md')]);
    assert.strictEqual(c.passed, true);
  });
  it('anything that is not a regular file (a FIFO) is NOT CHECKED, never read', async (t) => {
    const root = makeTempDir('gt-eo-fifo-');
    try { require('child_process').execFileSync('mkfifo', [path.join(root, 'pipe.md')]); } catch (e) { t.skip(`cannot create a FIFO here: ${e.code || e.message}`); return; }
    const [c] = await runIn(root, [sw(KEY, 'pipe.md')]);
    assert.strictEqual(c.notChecked, true);
    assert.match(c.message, /regular file/);
  });
  it('100 entries on one 5 MB file read it once: 100 entries cost a small multiple of one entry, never 100x', () => {
    const line = 'a'.repeat(1999);
    const root = makeTempDir('gt-eo-100-');
    fs.writeFileSync(path.join(root, 'big.md'), Array.from({ length: 2600 }, (_, i) => (i === 7 ? 'MARK one' : line)).join('\n'));
    const { checkExactlyOnce } = require('../src/modules/documentation-exactly-once');
    const runWith = (count) => {
      const entries = Array.from({ length: count }, () => ({ file: 'big.md', startsWith: 'MARK' }));
      const out = [];
      const t0 = cpuClock();
      checkExactlyOnce({ _notChecked() {} }, root, { addCheck: (n, p) => out.push(p) }, { modules: { documentation: { exactlyOnce: entries } } });
      return { ms: cpuClock() - t0, out };
    };
    // A ratio inside one process, minimum of several runs each: re-reading the file per entry would cost ~100x one entry, reading it once about 1x.
    let one = Infinity; let hundred = Infinity; let last;
    for (let i = 0; i < 5; i += 1) { one = Math.min(one, runWith(1).ms); last = runWith(100); hundred = Math.min(hundred, last.ms); }
    assert.ok(hundred < 10 * Math.max(one, 1), `100 entries took ${hundred.toFixed(1)} ms of CPU against ${one.toFixed(1)} ms for one`);
    const ms = hundred;
    assert.ok(ms < HANG_GUARD_MS, `took ${ms} ms of CPU`);
    const { out } = last;
    assert.strictEqual(out.length, 100);
    assert.ok(out.every((p) => p === true));
  });
  it('a non-string label is ignored and never printed as an object', async () => {
    const [c] = await run({ 'S.md': BEFORE }, [{ file: 'S.md', startsWith: KEY, label: { a: 1 } }]);
    assert.doesNotMatch(c.message, /\[object|\{/);
  });
  it('nothing from the file is printed except line numbers', async () => {
    const [c] = await run({ 'S.md': 'zzSECRETzz\nzzSECRETzz\n' }, [{ file: 'S.md', startsWith: 'zz' }]);
    assert.doesNotMatch(c.message, /SECRET/);
  });
  it('a 5 MB file of 2,000-character lines with a 300-character literal grows linearly with the file', async () => {
    const line = 'a'.repeat(2000);
    const { checkExactlyOnce } = require('../src/modules/documentation-exactly-once');
    const conf = { modules: { documentation: { exactlyOnce: [{ file: 'big.md', contains: 'a'.repeat(299) + 'b' }] } } };
    const rootFor = (lines) => {
      const root = makeTempDir('gt-eo-big-');
      fs.writeFileSync(path.join(root, 'big.md'), Array.from({ length: lines }, () => line).join('\n'));
      return root;
    };
    const grew1 = await assertGrowsLinearly(assert, 'exactly-once literal scan', (lines) => {
      const root = rootFor(lines);
      return () => checkExactlyOnce({ _notChecked() {} }, root, { addCheck() {} }, conf);
    }, { sizes: [325, 2600] });
    const out = [];
    checkExactlyOnce({ _notChecked() {} }, rootFor(2600), { addCheck: (n, p, d) => out.push(d) }, conf);
    const ms = grew1.tLarge;
    assert.ok(ms < HANG_GUARD_MS, `took ${ms} ms of CPU`);
    assert.strictEqual(out.length, 1);
  });
  it('more than 100 entries: the rest are NOT CHECKED, not run', async () => {
    const many = Array.from({ length: 150 }, () => sw(KEY));
    const r = await run({ 'S.md': AFTER }, many);
    assert.strictEqual(r.filter((c) => c.name.startsWith('documentation:exactly-once:')).length, 100);
    assert.ok(r.some((c) => c.notChecked && /100/.test(c.message)));
  });
});
