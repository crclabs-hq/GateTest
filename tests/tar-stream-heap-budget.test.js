'use strict';

/**
 * Control-pair verification for TarStreamParser in-memory heap budget (`maxTotalBytes`):
 *   1. Positive control: small tar stream under `maxTotalBytes` retains every entry cleanly.
 *   2. Heap-OOM protection control: 40 x 64 KiB tar stream parsed with `maxTotalBytes: 256 KiB`
 *      strictly bounds `retainedBytes <= 256 KiB`, sets `truncated: true` and `heapBudgetHit: true`,
 *      records every deferred text file as `'heap-budget'` in `skipped`, preserves binary/oversize
 *      classification, and never corrupts retained entries.
 *   3. Option validation control: `DEFAULT_MAX_TOTAL_BYTES` is 16 MiB and 0/invalid values fall back.
 *   4. Spool-mode control: disk-spooled reads do not count toward in-memory `retainedBytes` or trip
 *      `heapBudgetHit`, keep all files readable on disk, and clean up temp dirs with zero leaks.
 *   5. Tar semantics control: GNU `L` long names and PAX `x` paths work for kept and deferred entries.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { TarStreamParser, DEFAULT_MAX_TOTAL_BYTES } = require('../website/app/lib/tar-stream-parse.js');
const { SnapshotSpool } = require('../website/app/lib/snapshot-spool.js');

const ROOT = 'repo-deadbeef/';
const END_BLOCKS = Buffer.alloc(1024, 0);

function tarHeader(name, size, type = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write('        ', 148, 8);
  header.write(type, 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return header;
}

function tarEntry(name, payload, type = '0') {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([tarHeader(name, data.length, type), padded]);
}

function buildTar(entries) {
  return Buffer.concat([
    ...entries.map(([name, body, type]) => tarEntry(name, body, type || '0')),
    END_BLOCKS,
  ]);
}

function feedChunks(parser, buf, chunkSize = 4096) {
  for (let off = 0; off < buf.length; off += chunkSize) {
    parser.push(buf.subarray(off, off + chunkSize));
  }
  parser.finish();
  return parser;
}

function taggedBlock(index, bytes) {
  const prefix = `// file-${String(index).padStart(2, '0')}\n`;
  const fillLen = Math.max(0, bytes - Buffer.byteLength(prefix, 'utf8'));
  return prefix + String.fromCharCode(97 + (index % 26)).repeat(fillLen);
}

describe('TarStreamParser heap budget guard (maxTotalBytes)', () => {
  it('positive control: small tar stream under maxTotalBytes retains every file cleanly', () => {
    const files = [
      ['src/index.js', 'export const ok = true;\n'],
      ['src/utf8.js', '// café — 日本語 — 🚀\nexport const n = 42;\n'],
      ['README.md', '# Sample Repo\n'.repeat(100)],
      ['empty.txt', ''],
    ];
    const tar = buildTar(files.map(([rel, text]) => [ROOT + rel, text]));
    const parser = feedChunks(new TarStreamParser({
      maxFileBytes: 1024 * 1024,
      maxFiles: 100,
      maxTotalBytes: 256 * 1024,
    }), tar, 333);

    const expectedBytes = files.reduce((sum, [, text]) => sum + Buffer.byteLength(text, 'utf8'), 0);
    assert.equal(parser.truncated, false);
    assert.equal(parser.heapBudgetHit, false);
    assert.equal(parser.truncatedBy, null);
    assert.equal(parser.skipped.size, 0);
    assert.equal(parser.contents.size, files.length);
    assert.equal(parser.retainedBytes, expectedBytes);
    assert.ok(parser.retainedBytes > 0);
    for (const [rel, text] of files) {
      assert.equal(parser.contents.get(rel), text);
      assert.ok(parser.digests.has(rel));
    }
  });

  it('heap-OOM protection: 40 x 64 KiB tar capped at 256 KiB bounds retainedBytes and records heap-budget skips', () => {
    const FILE_BYTES = 64 * 1024;
    const BUDGET = 256 * 1024;
    const entries = [];
    const expected = new Map();
    for (let i = 0; i < 40; i++) {
      const rel = `src/mod-${String(i).padStart(2, '0')}.js`;
      const text = taggedBlock(i, FILE_BYTES);
      expected.set(rel, text);
      entries.push([ROOT + rel, text]);
    }
    const tar = buildTar(entries);
    const parser = feedChunks(new TarStreamParser({
      maxFileBytes: 1024 * 1024,
      maxFiles: 1000,
      maxTotalBytes: BUDGET,
    }), tar, 700);

    assert.equal(parser.truncated, true);
    assert.equal(parser.heapBudgetHit, true);
    assert.equal(parser.truncatedBy, 'bytes');
    assert.ok(parser.retainedBytes <= BUDGET, `retainedBytes ${parser.retainedBytes} exceeded ${BUDGET}`);
    assert.equal(parser.retainedBytes, BUDGET);
    assert.equal(parser.contents.size, 4);
    assert.equal(parser.paths.length, 40);
    assert.equal(parser.digests.size, 40);

    for (let i = 0; i < 40; i++) {
      const rel = `src/mod-${String(i).padStart(2, '0')}.js`;
      if (i < 4) {
        assert.equal(parser.contents.get(rel), expected.get(rel), `retained entry ${rel} must be intact`);
        assert.equal(parser.skipped.has(rel), false);
      } else {
        assert.equal(parser.contents.has(rel), false, `deferred entry ${rel} must not sit in contents Map`);
        assert.equal(parser.skipped.get(rel), 'heap-budget');
      }
    }
  });

  it('binary and oversize classification stay accurate after heap budget is reached, and smaller fitting entries still keep', () => {
    const tar = buildTar([
      [ROOT + 'a.js', 'a'.repeat(800)],
      [ROOT + 'too-big-for-rem.js', 'b'.repeat(500)],
      [ROOT + 'img.bin', Buffer.concat([Buffer.from([0x89, 0x50, 0x00, 0x47]), Buffer.alloc(600, 1)])],
      [ROOT + 'oversize.txt', 'z'.repeat(2000)],
      [ROOT + 'fits-rem.js', 'c'.repeat(150)],
    ]);
    const parser = feedChunks(new TarStreamParser({
      maxFileBytes: 1500,
      maxFiles: 50,
      maxTotalBytes: 1000,
    }), tar, 513);

    assert.equal(parser.heapBudgetHit, true);
    assert.equal(parser.truncated, true);
    assert.equal(parser.retainedBytes, 950);
    assert.equal(parser.contents.get('a.js'), 'a'.repeat(800));
    assert.equal(parser.contents.get('fits-rem.js'), 'c'.repeat(150));
    assert.equal(parser.contents.has('too-big-for-rem.js'), false);
    assert.equal(parser.skipped.get('too-big-for-rem.js'), 'heap-budget');
    assert.equal(parser.skipped.get('img.bin'), 'binary');
    assert.equal(parser.skipped.get('oversize.txt'), 'oversize');
  });

  it('validates maxTotalBytes: 0 or invalid values fall back cleanly to DEFAULT_MAX_TOTAL_BYTES (16 MiB)', () => {
    assert.equal(DEFAULT_MAX_TOTAL_BYTES, 16 * 1024 * 1024);
    for (const bad of [0, -1, -1024, NaN, Infinity, -Infinity, 12.5, '1024', null]) {
      const p = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 10, maxTotalBytes: bad });
      assert.equal(p.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES, `expected fallback for ${String(bad)}`);
    }
    const omitted = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 10 });
    assert.equal(omitted.maxTotalBytes, DEFAULT_MAX_TOTAL_BYTES);
    const custom = new TarStreamParser({ maxFileBytes: 1024, maxFiles: 10, maxTotalBytes: 65536 });
    assert.equal(custom.maxTotalBytes, 65536);
  });

  it('spool-mode control: disk spool does not trip RAM heap budget and cleans up temp dir with zero leaks', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-heap-budget-spool-'));
    const spool = new SnapshotSpool({ dir: tmpRoot });
    const entries = [];
    for (let i = 0; i < 40; i++) {
      entries.push([`${ROOT}src/s-${String(i).padStart(2, '0')}.js`, taggedBlock(i, 64 * 1024)]);
    }
    const tar = buildTar(entries);
    try {
      const parser = feedChunks(new TarStreamParser({
        maxFileBytes: 1024 * 1024,
        maxFiles: 1000,
        maxTotalBytes: 256 * 1024,
        spool,
      }), tar, 4096);

      assert.equal(parser.heapBudgetHit, false);
      assert.equal(parser.truncated, false);
      assert.equal(parser.retainedBytes, 0, 'disk-spooled entries must not count as in-memory retainedBytes');
      assert.equal(parser.skipped.size, 0);
      assert.equal(parser.contents.size, 40);
      assert.equal(parser.contents.get('src/s-00.js'), taggedBlock(0, 64 * 1024));
      assert.equal(parser.contents.get('src/s-39.js'), taggedBlock(39, 64 * 1024));
      assert.ok(fs.existsSync(spool.root));
    } finally {
      spool.dispose();
    }
    assert.equal(fs.existsSync(spool.root), false, 'spool directory must be removed on dispose');
    assert.deepEqual(fs.readdirSync(tmpRoot), [], 'no temp entries leaked in spool parent dir');
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('preserves GNU L long names and PAX x paths across kept and heap-budget deferred entries', () => {
    const longRel = 'deep/' + 'l'.repeat(110) + '/kept.js';
    const paxRel = 'pax/' + 'p'.repeat(110) + '/deferred.js';
    const paxRec = `path=${ROOT}${paxRel}\n`;
    const paxLen = paxRec.length + String(paxRec.length).length + 1;
    const paxPayload = `${paxLen} ${paxRec}`;
    const tar = buildTar([
      ['meta', `${ROOT}${longRel}\0`, 'L'],
      ['placeholder-1', 'x'.repeat(300), '0'],
      ['meta', paxPayload, 'x'],
      ['placeholder-2', 'y'.repeat(300), '0'],
    ]);
    const parser = feedChunks(new TarStreamParser({
      maxFileBytes: 1024 * 1024,
      maxFiles: 50,
      maxTotalBytes: 400,
    }), tar, 257);

    assert.deepEqual(parser.paths, [longRel, paxRel]);
    assert.equal(parser.contents.get(longRel), 'x'.repeat(300));
    assert.equal(parser.contents.has(paxRel), false);
    assert.equal(parser.skipped.get(paxRel), 'heap-budget');
    assert.equal(parser.heapBudgetHit, true);
    assert.equal(parser.retainedBytes, 300);
  });
});
