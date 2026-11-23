'use strict';

/**
 * The GitHub and GitLab archive reads stream and spool, as the Merjax read does (repo-snapshot.js readStreamedSnapshot).
 *
 *   A. a streamed, spooled read keeps almost none of the repository text in the heap (positive control: spool:false
 *      keeps it all, so the probe can see a leak);
 *   B. what is kept, listed, skipped and digested equals parseTar's answer over the same tar (GitHub and GitLab);
 *   C. every limit of the buffered read still holds with its reason: compressed cap (declared and streamed), decompressed
 *      cap, file cap, per-file cap, a corrupt or cut-off archive;
 *   D. dispose leaves no spool directory, and a failed read leaves none either;
 *   E. SnapshotSpool.clone is independent of the original (the archive cache hands each reader its own).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const zlib = require('node:zlib');

const lib = path.join(__dirname, '..', 'website', 'app', 'lib');
const { fetchPublicRepoSnapshot, fetchPublicGitlabSnapshot, parseTar } = require(path.join(lib, 'repo-snapshot.js'));
const { SnapshotSpool } = require(path.join(lib, 'snapshot-spool.js'));

function tarEntry(name, data) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write('        ', 148, 8);
  header.write('0', 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}
function buildTar(entries) {
  const parts = entries.map(([name, body]) => tarEntry(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')));
  parts.push(Buffer.alloc(1024, 0));
  return Buffer.concat(parts);
}
/** A response whose body is a real stream of 64 KiB chunks (never one arrayBuffer), like the network. */
function streamResponse(gz, { declare = true } = {}) {
  let off = 0;
  return {
    ok: true,
    status: 200,
    headers: { get: (h) => (declare && /content-length/i.test(h) ? String(gz.length) : null) },
    body: new ReadableStream({
      pull(controller) {
        if (off >= gz.length) { controller.close(); return; }
        controller.enqueue(new Uint8Array(gz.subarray(off, off + 65536)));
        off += 65536;
      },
    }),
  };
}
const fetchOf = (gz, o) => async () => streamResponse(gz, o);
const github = (gz, extra = {}, o) => fetchPublicRepoSnapshot('acme', 'app', 'main', { fetchImpl: fetchOf(gz, o), ...extra });
const gitlab = (gz, extra = {}, o) => fetchPublicGitlabSnapshot('grp/app', 'main', { fetchImpl: fetchOf(gz, o), ...extra });
const spoolDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gatetest-spool-'));

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

function words(n, seed) {
  let s = ''; let x = seed;
  while (s.length < n) { x = (x * 1103515245 + 12345) & 0x7fffffff; s += `w${x.toString(36)} `; }
  return s;
}

describe('A. a GitHub / GitLab read keeps the repository text out of the heap', () => {
  const entries = [];
  for (let i = 0; i < 400; i++) entries.push([`app-abc123/src/f${i}.ts`, words(100 * 1024, i + 1)]);
  const gz = zlib.gzipSync(buildTar(entries)); // ~40 MB of text

  for (const [name, read] of [['GitHub', github], ['GitLab', gitlab]]) {
    it(`${name}: spooled read holds metadata only; the in-memory read of the same archive holds it all`, async () => {
      gc();
      const b0 = process.memoryUsage().heapUsed;
      const mem = await read(gz, { spool: false, maxBytes: 200 * 1024 * 1024 });
      gc();
      const memGrown = (process.memoryUsage().heapUsed - b0) / 1048576;
      assert.strictEqual(mem.contents.size, 400);
      assert.ok(memGrown > 30, `positive control: the in-memory read must hold ~40 MB, held ${memGrown.toFixed(1)} MB`);
      gc();
      const b1 = process.memoryUsage().heapUsed;
      const spooled = await read(gz, { maxBytes: 200 * 1024 * 1024 });
      gc();
      const grown = (process.memoryUsage().heapUsed - b1) / 1048576;
      try {
        assert.strictEqual(spooled.contents.size, 400);
        assert.ok(!(spooled.contents instanceof Map));
        assert.ok(grown < 8, `the spooled read held ${grown.toFixed(1)} MB of heap`);
        assert.ok(spooled.contents.get('src/f7.ts').length > 100000, 'a read still returns the real text');
      } finally { spooled.dispose(); }
      assert.strictEqual(mem.contents.size, 400, 'the in-memory snapshot outlived the measurement');
    });
  }
});

describe('B. coverage equals the buffered parser\'s', () => {
  const big = 'x'.repeat(1024 * 1024 + 10);
  const entries = [
    ['app-1/README.md', '# hi\n'], ['app-1/src/a.js', 'module.exports = 1;\n'], ['app-1/empty.txt', ''],
    ['app-1/img.png', Buffer.concat([Buffer.from('PNG'), Buffer.alloc(40, 0), Buffer.from('tail')])],
    ['app-1/docs/big.md', big], ['app-1/src/b.js', 'b\n'], ['app-1/src/c.js', 'c\n'],
  ];
  const tar = buildTar(entries);
  const gz = zlib.gzipSync(tar);
  for (const maxFiles of [100, 3]) {
    for (const [name, read, source] of [['GitHub', github, 'tarball'], ['GitLab', gitlab, 'gitlab-tarball']]) {
      it(`${name}, maxFiles ${maxFiles}: paths, kept text, skipped reasons, oversize digests and truncation match parseTar`, async () => {
        const want = parseTar(tar, { maxFileBytes: 1024 * 1024, maxFiles });
        const got = await read(gz, { maxFiles });
        try {
          assert.strictEqual(got.source, source);
          assert.deepStrictEqual(got.paths, want.allPaths);
          assert.deepStrictEqual([...got.contents.keys()].sort(), [...want.entries.keys()].sort());
          for (const [p, b] of want.entries) assert.strictEqual(got.contents.get(p), b.toString('utf8'), p);
          assert.deepStrictEqual([...got.skipped], [...want.skipped]);
          assert.deepStrictEqual([...got.oversizeDigests], [...want.oversizeDigests]);
          assert.strictEqual(got.truncated, want.truncated);
          assert.strictEqual(typeof got.warning, want.truncated ? 'string' : 'object');
          assert.strictEqual(got.endMissing, false);
        } finally { got.dispose(); }
      });
    }
  }
});

describe('C. every limit still holds, with its reason', () => {
  const gzOf = (entries) => zlib.gzipSync(buildTar(entries));
  const small = gzOf([['a-1/x.txt', 'x\n']]);

  it('a declared size over the compressed cap is refused before the body is read', async () => {
    await assert.rejects(github(small, { maxBytes: 10 }), /public archive for acme\/app is \d+ bytes compressed — over the 10-byte snapshot cap/);
    await assert.rejects(gitlab(small, { maxBytes: 10 }), /public archive for grp\/app@main is \d+ bytes compressed — over the 10-byte snapshot cap/);
  });
  it('a body with no declared size is stopped at the cap while streaming', async () => {
    const noise = zlib.gzipSync(buildTar([['a-1/x.txt', words(400 * 1024, 3)]]));
    await assert.rejects(github(noise, { maxBytes: 1024 }, { declare: false }), /exceeded the 1024-byte snapshot cap/);
    await assert.rejects(gitlab(noise, { maxBytes: 1024 }, { declare: false }), /exceeded the 1024-byte snapshot cap/);
  });
  it('a decompression bomb is stopped at eight times the compressed cap', async () => {
    const bomb = gzOf([['a-1/zeros.txt', 'a'.repeat(900 * 1024)]]); // compresses to a few KB
    await assert.rejects(github(bomb, { maxBytes: 2000, maxFileBytes: 4 * 1024 * 1024 }), /could not be decompressed \(more than 16000 bytes once decompressed\)/);
    assert.ok(bomb.length < 2000, 'the bomb itself fits the compressed cap');
  });
  it('control: the same archive under a cap that fits it reads', async () => {
    const ok = await github(gzOf([['a-1/zeros.txt', 'a'.repeat(900 * 1024)]]), { maxBytes: 200 * 1024, maxFileBytes: 4 * 1024 * 1024 });
    try { assert.strictEqual(ok.contents.get('zeros.txt').length, 900 * 1024); } finally { ok.dispose(); }
  });
  it('a corrupt body and a cut-off archive are errors, never a quiet partial read', async () => {
    await assert.rejects(github(Buffer.from('not a gzip body at all')), /could not be decompressed/);
    const whole = gzOf([['a-1/x.txt', words(200 * 1024, 5)]]);
    await assert.rejects(github(whole.subarray(0, Math.floor(whole.length / 2))), /could not be decompressed|ended early/);
  });
  it('an archive without its end-of-archive blocks is read but says it may be cut short', async () => {
    const noEnd = zlib.gzipSync(Buffer.concat([tarEntry('a-1/x.txt', Buffer.from('x\n'))]));
    const got = await github(noEnd);
    try {
      assert.strictEqual(got.endMissing, true);
      assert.match(got.warning, /without its end-of-archive marker/);
    } finally { got.dispose(); }
  });
});

describe('D. nothing is left on disk', () => {
  const gz = zlib.gzipSync(buildTar([['a-1/x.txt', 'hello\n'], ['a-1/y.txt', 'world\n']]));
  it('dispose removes the spool directory of a GitHub and a GitLab read', async () => {
    const before = spoolDirs().length;
    const a = await github(gz);
    const b = await gitlab(gz);
    assert.strictEqual(spoolDirs().length, before + 2, 'positive control: each read made one spool');
    a.dispose(); b.dispose(); b.dispose();
    assert.strictEqual(spoolDirs().length, before, 'spool count after dispose');
  });
  it('a read that fails part-way (corrupt body, over the cap) leaves no spool', async () => {
    const before = spoolDirs().length;
    await assert.rejects(github(Buffer.from('garbage')));
    await assert.rejects(github(gz, { maxBytes: 5 }));
    assert.strictEqual(spoolDirs().length, before);
  });
});

describe('E. a cloned spool is independent of the original', () => {
  it('disposing the clone leaves the original readable, and the original going leaves the clone readable', () => {
    const a = new SnapshotSpool();
    a.add('x.txt', Buffer.from('one'));
    a.add('y.txt', Buffer.from('two!'));
    const b = a.clone();
    assert.strictEqual(b.read('x.txt'), 'one');
    assert.strictEqual(a.totalBytes(), 7);
    b.dispose();
    assert.strictEqual(a.read('y.txt'), 'two!', 'the original after the clone went');
    const c = a.clone();
    a.dispose();
    assert.strictEqual(c.read('y.txt'), 'two!', 'the clone after the original went');
    assert.throws(() => a.clone(), /disposed/);
    c.dispose();
  });
});
