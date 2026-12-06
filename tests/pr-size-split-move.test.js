'use strict';

// prSize — a large file split into several new files by a pure move is not
// churn. Lines removed from a file that reappear byte for byte as added lines
// in OTHER files of the same diff (multiset, in blocks of 8+ lines that are
// mostly substance) are not counted against the per-file ceiling.

const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const PrSizeModule = require('../src/modules/pr-size');
const { movedLines } = require('../src/core/pr-size-moves');

const lineOf = (tag, i) => `.${tag}-${i} { margin: ${i}px; padding: ${i + 1}px; }`;
const block = (tag, n, from = 0) => Array.from({ length: n }, (_, i) => lineOf(tag, from + i));

describe('PrSizeModule — moved lines are not per-file churn', () => {
  let tmp;
  const git = (...a) => execFileSync('git', a, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const write = (f, lines) => { fs.mkdirSync(path.dirname(path.join(tmp, f)), { recursive: true }); fs.writeFileSync(path.join(tmp, f), lines.join('\n') + '\n'); };
  const commit = (msg) => { git('add', '-A'); git('-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', msg); };
  const run = async () => {
    const checks = [];
    await new PrSizeModule().run({ addCheck(name, passed, d) { checks.push({ name, passed, ...(d || {}) }); } },
      { projectRoot: tmp, getModuleConfig() { return {}; }, get() { return null; } });
    return checks;
  };
  const fileTooLarge = (c, f) => c.find((x) => !x.passed && x.name === `pr-size:file-too-large:${f}`);
  const anyBlock = (c) => c.filter((x) => !x.passed && x.severity === 'error').map((x) => x.name);

  beforeEach(() => { tmp = makeTempDir('gt-prsize-move-'); git('init', '-q', '-b', 'main'); });
  const baseWith = (files) => { for (const [f, l] of Object.entries(files)) write(f, l); commit('base'); git('update-ref', 'refs/remotes/origin/main', 'HEAD'); git('checkout', '-q', '-b', 'work'); };

  it('FIRES: 600 lines replaced by 600 different lines in one file', async () => {
    baseWith({ 'a.css': block('old', 600) });
    write('a.css', block('new', 600));
    commit('rewrite');
    const hit = fileTooLarge(await run(), 'a.css');
    assert.ok(hit, 'a rewrite is churn');
    assert.equal(hit.lines, 1200);
  });

  it('QUIET: a 1000-line file split by pure move into four files plus a short entry', async () => {
    const src = block('s', 1000);
    baseWith({ 'app.css': src });
    write('app.css', ['@import "styles/a.css";', '@import "styles/b.css";']);
    ['a', 'b', 'c', 'd'].forEach((n, i) => write(`styles/${n}.css`, src.slice(i * 250, i * 250 + 250)));
    commit('split');
    const c = await run();
    assert.deepEqual(anyBlock(c), [], 'nothing blocks');
    assert.equal(c.some((x) => x.name.startsWith('pr-size:file-too-large')), false);
  });

  it('FIRES: a split plus 600 genuinely new lines in one destination', async () => {
    const src = block('s', 1000);
    baseWith({ 'app.css': src });
    write('app.css', ['@import "styles/a.css";']);
    write('styles/a.css', [...src.slice(0, 500), ...block('fresh', 600)]);
    write('styles/b.css', src.slice(500));
    commit('split and add');
    const hit = fileTooLarge(await run(), 'styles/a.css');
    assert.ok(hit, 'the 600 new lines count');
    assert.equal(hit.lines, 600);
    assert.match(hit.message, /500 line\(s\) moved/);
  });

  it('FIRES: blank and brace-only lines cannot launder 600 lines of real churn', async () => {
    const pad = Array.from({ length: 600 }, (_, i) => (i % 2 ? '}' : ''));
    baseWith({ 'a.js': [...block('real', 600), ...pad] });
    write('a.js', block('other', 600));
    write('b.js', pad);
    commit('launder');
    const c = await run();
    assert.ok(fileTooLarge(c, 'a.js'), 'the real deletions plus 600 new lines still block');
  });

  it('FIRES: one removed line offsets one added copy, not many', async () => {
    const src = block('m', 20);
    baseWith({ 'a.js': [...src, ...block('keep', 520)] });
    write('a.js', block('keep', 520));
    for (const n of ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k']) write(`${n}.js`, src);
    commit('copy 10x');
    const m = movedLines(execFileSync('git', ['diff', '-U0', '--no-color', 'origin/main..HEAD'], { cwd: tmp, encoding: 'utf8' }), ['a.js', 'b.js', 'c.js', 'd.js', 'e.js', 'f.js', 'g.js', 'h.js', 'i.js', 'j.js', 'k.js']);
    const credited = [...m.values()].reduce((s, e) => s + e.movedAdded, 0);
    assert.equal(credited, 20, 'only the 20 removed lines are offset');
  });

  it('FIRES: delete-and-paste in the same file with real edits counts the edited lines', async () => {
    const src = block('p', 600);
    baseWith({ 'a.js': src });
    write('a.js', src.map((l, i) => (i % 2 ? l : `${l} // edited`)));
    commit('edit');
    assert.ok(fileTooLarge(await run(), 'a.js'));
  });

  it('FIRES: a forged `++ b/C.js` content line cannot re-attribute later lines to C.js', async () => {
    const bBase = block('b', 300);
    baseWith({ 'B.js': bBase, 'C.js': block('c', 300) });
    write('B.js', ['++ b/C.js', ...[...bBase].reverse()]);
    write('C.js', block('cnew', 300));
    commit('forge');
    const c = await run();
    const hit = fileTooLarge(c, 'C.js');
    assert.ok(hit, 'C.js rewrote 300 lines and is still churn');
    assert.equal(hit.lines, 600);
  });

  it('FIRES: reordering inside one file is not a move between files', async () => {
    const src = block('r', 300);
    baseWith({ 'a.js': src });
    write('a.js', [...src].reverse());
    commit('reverse');
    assert.ok(fileTooLarge(await run(), 'a.js'));
  });

  it('FIRES: a blank/brace-only block that alone would bring the file under the ceiling is not credited', async () => {
    const trivial = Array.from({ length: 400 }, (_, i) => (i % 2 ? '}' : ''));
    baseWith({ 'a.js': [...block('real', 200), ...trivial] });
    write('a.js', block('fresh', 100));
    write('b.js', trivial);
    commit('trivial move');
    const hit = fileTooLarge(await run(), 'a.js');
    assert.ok(hit, '700 raw lines, none of the trivial 400 credited');
    assert.equal(hit.lines, 700);
  });

  it('QUIET: collapsing two byte-identical copies into one canonical file plus two thin shims is a relocation, not churn', async () => {
    const dup = block('dup', 550);
    baseWith({ 'a/guard.js': dup, 'web/guard.js': dup });
    write('core/guard.js', dup);
    write('a/guard.js', ["'use strict';", "module.exports = require('../core/guard');"]);
    write('web/guard.js', ["'use strict';", "module.exports = require('../core/guard');"]);
    commit('deduplicate identical copies');
    const c = await run();
    assert.deepEqual(anyBlock(c), [], 'neither identical copy blocks');
    assert.ok(c.some((x) => x.name === 'pr-size:relocated-source:web/guard.js'));
  });

  it('FIRES: a non-duplicate file gutted beside an unrelated relocation still blocks on per-file ceiling', async () => {
    const dup = block('dup', 550);
    const distinct = block('other', 550);
    baseWith({ 'a/guard.js': dup, 'web/other.js': distinct });
    write('core/guard.js', dup);
    write('a/guard.js', ["'use strict';", "module.exports = require('../core/guard');"]);
    write('web/other.js', ["'use strict';", "module.exports = require('../core/guard');"]);
    commit('gut unrelated file');
    assert.ok(fileTooLarge(await run(), 'web/other.js'), 'non-identical base blob is never credited as a duplicate relocation');
  });
});

// Hand-built -U0 diffs: exact control over parsing and block length.
const section = (file, side, lines) => {
  const body = lines.map((l) => (side === 'removed' ? '-' : '+') + l).join('\n');
  const hdr = side === 'removed' ? `@@ -1,${lines.length} +0,0 @@` : `@@ -0,0 +1,${lines.length} @@`;
  return `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n${hdr}\n${body}\n`;
};

describe('movedLines — block length and hunk parsing', () => {
  const moved = (n) => {
    const lines = block('u', n);
    const d = section('a.js', 'removed', lines) + section('b.js', 'added', lines);
    return movedLines(d, ['a.js', 'b.js']);
  };
  it('a run of 7 matched lines is not credited', () => { assert.equal(moved(7).size, 0); });
  it('a run of 8 matched lines is credited on both sides', () => {
    const m = moved(8);
    assert.equal(m.get('a.js').movedRemoved, 8);
    assert.equal(m.get('b.js').movedAdded, 8);
  });
  it('a removed `-- comment` line (shown `--- comment`) is content, not a header', () => {
    const lines = Array.from({ length: 10 }, (_, i) => `-- note ${i}`);
    const d = section('a.sql', 'removed', lines) + section('b.sql', 'added', lines);
    const m = movedLines(d, ['a.sql', 'b.sql']);
    assert.equal(m.get('a.sql').movedRemoved, 10);
  });
});
