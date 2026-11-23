'use strict';
// Measured 2026-11-21: Tallrig PR 9604 changed docs/STATUS.md (2.98 MB, over the per-file read limit);
// the scan recorded changedFiles 3 of 4. A file over the limit on BOTH sides had no digest on either,
// so an edit to it was invisible. Doctrine 1/6: it is changed AND unread, never absent.
// Real tar bytes -> both archive parsers -> real resultFromSnapshot -> the executor's own digest rule.
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { parseTar } = require('../website/app/lib/repo-snapshot.js');
const { TarStreamParser } = require('../website/app/lib/tar-stream-parse.js');

function tarEntry(name, data) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8); header.write('0000000\0', 108, 8); header.write('0000000\0', 116, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12); header.write('        ', 148, 8); header.write('0', 156, 1);
  header.write('ustar\0', 257, 6); header.write('00', 263, 2);
  let sum = 0; for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0); data.copy(padded);
  return Buffer.concat([header, padded]);
}
const archive = (files) => Buffer.concat([...Object.entries(files).map(([n, d]) => tarEntry(`r-x/${n}`, Buffer.from(d))), Buffer.alloc(1024, 0)]);
const LIMIT = 1000;
const opts = { maxFileBytes: LIMIT, maxFiles: 100, maxRetainedBytes: 1e6 };
const big = (c) => c.repeat(LIMIT + 500);

function viaParseTar(files) { const r = parseTar(archive(files), opts); return { paths: r.allPaths, contents: new Map([...r.entries].map(([p, b]) => [p, b.toString()])), truncated: r.truncated, warning: null, skipped: r.skipped, oversizeDigests: r.oversizeDigests }; }
function viaStream(files) {
  const p = new TarStreamParser(opts); const buf = archive(files);
  for (let i = 0; i < buf.length; i += 700) p.push(buf.subarray(i, i + 700)); // odd chunks: boundaries inside blocks
  p.finish();
  return { paths: p.paths, contents: p.contents, truncated: p.truncated, warning: null, skipped: p.skipped, oversizeDigests: p.oversizeDigests };
}

describe('a changed file over the per-file limit is counted', () => {
  let resultFromSnapshot;
  before(() => { ({ resultFromSnapshot } = loadTsTree('app/lib/gluecron-client.ts')); });
  for (const [label, read] of [['whole-buffer parser', viaParseTar], ['streaming parser (the Merjax path)', viaStream]]) {
    it(`${label}: edited oversize file has a digest that differs; unchanged one matches; counted oversize`, () => {
      const d = (files) => resultFromSnapshot(read(files), 'tarball', () => true, undefined, 100, true);
      const base = d({ 'a.js': 'x', 'docs/STATUS.md': big('a'), 'docs/SAME.md': big('s') });
      const head = d({ 'a.js': 'x', 'docs/STATUS.md': big('b'), 'docs/SAME.md': big('s') });
      assert.notEqual(head.digests.get('docs/STATUS.md'), base.digests.get('docs/STATUS.md'));
      assert.ok(head.digests.get('docs/STATUS.md'));
      assert.equal(head.digests.get('docs/SAME.md'), base.digests.get('docs/SAME.md'));
      assert.equal(head.contentOf('docs/STATUS.md'), undefined, 'never loaded as text');
      assert.deepEqual(head.unreadFiles, { binary: 0, oversize: 2, unspecified: 0 });
      assert.deepEqual(head.fileContents.map((f) => f.path), ['a.js']);
    });
    it(`${label}: control, a small repo with no oversize file has no extra digest and no unread`, () => {
      const r = resultFromSnapshot(read({ 'a.js': 'x', 'b.js': 'y' }), 'tarball', () => true, undefined, 100, true);
      assert.equal(r.digests.size, 2);
      assert.deepEqual(r.unreadFiles, { binary: 0, oversize: 0, unspecified: 0 });
    });
  }
  it('control: a binary file stays out of the digests (a changed image is not a "not judged" PR)', () => {
    const files = { 'a.js': 'x' };
    const buf = Buffer.concat([tarEntry('r-x/a.js', Buffer.from('x')), tarEntry('r-x/i.png', Buffer.from([1, 0, 2, 0])), Buffer.alloc(1024, 0)]);
    const p = new TarStreamParser(opts); p.push(buf); p.finish();
    const r = resultFromSnapshot({ paths: p.paths, contents: p.contents, truncated: false, warning: null, skipped: p.skipped, oversizeDigests: p.oversizeDigests }, 'tarball', () => true, undefined, 100, true);
    assert.deepEqual([...r.digests.keys()], ['a.js']);
    assert.equal(r.unreadFiles.binary, 1);
    void files;
  });
});
