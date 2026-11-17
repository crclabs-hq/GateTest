'use strict';
/**
 * The Merjax/Gluecron archive is read as a stream (body -> gunzip -> incremental
 * tar parser). Measured 2026-11-15: ccantynz/gatetest is 71.5 MiB compressed,
 * mostly PNGs, and the buffered read threw at the 40 MiB cap and fell back to 200
 * per-file reads. Control pairs: the big-binary archive that threw before now
 * returns every text file; the small ordinary archive equals parseTar's answer.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const zlib = require('node:zlib');

const lib = path.resolve(__dirname, '../website/app/lib');
const { fetchGluecronArchiveSnapshot, parseTar } = require(path.join(lib, 'repo-snapshot.js'));
const { TarStreamParser } = require(path.join(lib, 'tar-stream-parse.js'));

const SIZES = [1, 7, 511, 513, 4096];

function header(name, size, type = '0', { prefix = '' } = {}) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write('0000644\0', 100, 8);
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12);
  h.write(type, 156, 1);
  h.write('ustar\0', 257, 6);
  if (prefix) h.write(prefix, 345, 155, 'utf8');
  return h;
}
function body(data) {
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return padded;
}
function entry(name, data, opts) { return Buffer.concat([header(name, data.length, '0', opts), body(data)]); }
function meta(type, data) { return Buffer.concat([header('meta', data.length, type), body(data)]); }
const END = Buffer.alloc(1024, 0);
const tarOf = (parts) => Buffer.concat([...parts, END]);
const T = (s) => Buffer.from(s, 'utf8');

/** A 200 Response whose body is a ReadableStream delivering `gz` in uneven chunks. */
function streamed(gz) {
  let off = 0, i = 0;
  const stream = new ReadableStream({
    pull(ctrl) {
      if (off >= gz.length) return ctrl.close();
      const n = SIZES[i++ % SIZES.length];
      ctrl.enqueue(new Uint8Array(gz.subarray(off, off + n)));
      off += n;
    },
  });
  return { ok: true, status: 200, headers: new Headers(), body: stream };
}
const load = (gz, opts = {}) => fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://git.example.test', fetchImpl: async () => streamed(gz), ...opts });
const W = 'r-3750914/';

describe('streamed archive read', () => {
  it('POSITIVE: a 42 MiB incompressible binary (over the old 40 MiB cap) beside text files returns every text file (threw on the buffered read)', async () => {
    const png = crypto.randomBytes(42 * 1024 * 1024);
    png[0] = 0; // NUL in the probe: binary
    const gz = zlib.gzipSync(tarOf([entry(W + 'shot.png', png), entry(W + 'a.js', T('A')), entry(W + 'src/b.js', T('B'))]));
    assert.ok(gz.length > 40 * 1024 * 1024, 'over the old 40 MiB buffered cap');
    const r = await load(gz);
    assert.deepEqual([...r.contents.keys()].sort(), ['a.js', 'src/b.js']);
    assert.equal(r.contents.get('src/b.js'), 'B');
    assert.deepEqual(r.paths, ['shot.png', 'a.js', 'src/b.js']);
    assert.equal(r.truncated, false);
    assert.equal(r.warning, null);
    // the legacy alias still bounds the transfer
    await assert.rejects(load(gz, { maxBytes: 100_000 }), /exceeded the 100000-byte snapshot cap/);
  });

  it('maxRetainedBytes reached: returns, truncated, warns with the count, still lists every path', async () => {
    const gz = zlib.gzipSync(tarOf([1, 2, 3, 4, 5].map((n) => entry(`${W}f${n}.js`, T('x'.repeat(100))))));
    const r = await load(gz, { maxRetainedBytes: 250 });
    assert.equal(r.contents.size, 2);
    assert.equal(r.truncated, true);
    assert.match(r.warning, /kept 2 text files; findings in the rest are not reported/);
    assert.equal(r.paths.length, 5);
    assert.ok(r.paths.includes('f5.js'));
  });

  it('maxFiles keeps its meaning: stops keeping contents, truncated, keeps listing', async () => {
    const gz = zlib.gzipSync(tarOf([1, 2, 3].map((n) => entry(`${W}f${n}.js`, T('x')))));
    const r = await load(gz, { maxFiles: 1 });
    assert.equal(r.contents.size, 1);
    assert.equal(r.truncated, true);
    assert.equal(r.paths.length, 3);
    assert.match(r.warning, /more than 1 text files/);
  });

  it('maxDownloadBytes exceeded: throws naming the cap (declared and streamed)', async () => {
    const gz = zlib.gzipSync(tarOf([entry(W + 'a.js', crypto.randomBytes(5000))]));
    await assert.rejects(load(gz, { maxDownloadBytes: 1000 }), /exceeded the 1000-byte snapshot cap/);
    const declared = async () => ({ ...streamed(gz), headers: new Headers({ 'content-length': '999999' }) });
    await assert.rejects(fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://h.test', fetchImpl: declared, maxDownloadBytes: 1000 }), /over the 1000-byte snapshot cap/);
  });

  it('a file over maxFileBytes is listed, not kept', async () => {
    const gz = zlib.gzipSync(tarOf([entry(W + 'big.txt', T('y'.repeat(3000))), entry(W + 'small.txt', T('z'))]));
    const r = await load(gz, { maxFileBytes: 1000 });
    assert.deepEqual(r.paths, ['big.txt', 'small.txt']);
    assert.deepEqual([...r.contents.keys()], ['small.txt']);
  });

  it('GNU long name, PAX path and ustar prefix resolve to the right path', async () => {
    const long = W + 'deep/' + 'd'.repeat(120) + '/long.js';
    const paxPath = W + 'pax/' + 'p'.repeat(110) + '/pax.js';
    const rec = `path=${paxPath}\n`;
    const pax = `${String(rec.length + String(rec.length).length + 1)} ${rec}`;
    const gz = zlib.gzipSync(tarOf([
      meta('L', T(long + '\0')), entry('trunc', T('L')),
      meta('x', T(pax)), entry('trunc2', T('P')),
      meta('g', T('19 comment=ignored\n')),
      entry('name.js', T('U'), { prefix: 'r-3750914/pre/fix' }),
    ]));
    const r = await load(gz);
    assert.deepEqual(r.paths, ['deep/' + 'd'.repeat(120) + '/long.js', 'pax/' + 'p'.repeat(110) + '/pax.js', 'pre/fix/name.js']);
    assert.equal(r.contents.get('pre/fix/name.js'), 'U');
    assert.equal(r.contents.get('pax/' + 'p'.repeat(110) + '/pax.js'), 'P');
  });

  it('unsafe paths (.., absolute, NUL) are not kept and do not throw', async () => {
    const gz = zlib.gzipSync(tarOf([
      entry(W + '../escape.js', T('e')), entry('r-1//abs.js', T('a')), meta('L', T('r-1/a\0b.js\0')), entry('x', T('n')),
      entry(W + 'ok.js', T('ok')),
    ]));
    const r = await load(gz);
    assert.deepEqual([...r.contents.keys()], ['ok.js']);
    assert.deepEqual(r.paths, ['ok.js']);
    const abs = zlib.gzipSync(tarOf([meta('L', T('top//abs/x.js\0')), entry('x', T('n'))]));
    assert.equal((await load(abs)).contents.size, 0);
  });

  it('corrupt gzip throws "could not be decompressed"; a tar cut off mid-file throws "ended early"', async () => {
    const good = zlib.gzipSync(tarOf([entry(W + 'a.js', T('A'.repeat(2000)))]));
    const bad = Buffer.concat([good.subarray(0, 10), Buffer.from('garbage-garbage-garbage')]);
    await assert.rejects(load(bad), /could not be decompressed/);
    await assert.rejects(load(good.subarray(0, good.length - 12)), /could not be decompressed/);
    const cut = zlib.gzipSync(Buffer.concat([header(W + 'a.js', 2000), T('A'.repeat(700))]));
    await assert.rejects(load(cut), /ended early/);
  });

  it('NEGATIVE control: a small ordinary archive equals parseTar over the same tar', async () => {
    const tar = tarOf([entry(W + 'a.js', T('A')), entry(W + 'dir/b.json', T('{"b":1}')), entry(W + 'bin.dat', Buffer.from([1, 0, 2]))]);
    const want = parseTar(tar, { maxFileBytes: 1024 * 1024, maxFiles: 100 });
    const r = await load(zlib.gzipSync(tar));
    assert.deepEqual(r.paths, want.allPaths);
    assert.deepEqual([...r.contents.entries()], [...want.entries].map(([p, b]) => [p, b.toString('utf8')]));
  });

  it('a body without a stream (arrayBuffer only) is read the same way', async () => {
    const gz = zlib.gzipSync(tarOf([entry(W + 'a.js', T('A'))]));
    const res = { ok: true, status: 200, headers: new Headers(), arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.length) };
    const r = await fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://h.test', fetchImpl: async () => res });
    assert.equal(r.contents.get('a.js'), 'A');
  });
});

const OPTS = { maxFileBytes: 1e6, maxFiles: 99, maxRetainedBytes: 1e9 };
function streamParse(tar, step) {
  const p = new TarStreamParser(OPTS);
  for (let o = 0; o < tar.length; o += step) p.push(tar.subarray(o, o + step));
  p.finish();
  return p;
}
const sameAsParseTar = (p, tar) => {
  const want = parseTar(tar, { maxFileBytes: OPTS.maxFileBytes, maxFiles: OPTS.maxFiles });
  assert.deepEqual(p.paths, want.allPaths);
  assert.deepEqual([...p.contents.entries()], [...want.entries].map(([k, b]) => [k, b.toString('utf8')]));
};

describe('incremental parser, directly', () => {
  const longName = W + 'deep/' + 'd'.repeat(120) + '/long.js';
  const rec = `path=${W}pax/${'p'.repeat(110)}/pax.js\n`;
  const pax = `${rec.length + String(rec.length).length + 1} ${rec}`;
  const tar = tarOf([
    meta('L', T(longName + '\0')), entry('trunc', T('L')),
    meta('x', T(pax)), entry('trunc2', T('P')),
    entry('name.js', T('U'), { prefix: 'r-3750914/pre/fix' }),
    entry(W + 'empty.txt', T('')), entry(W + 'tail.js', T('T'.repeat(700))),
  ]);
  for (const step of [1, 300, 511, 513, tar.length]) {
    it(`chunks of ${step} bytes give parseTar's answer (headers and data split across chunks)`, () => {
      const p = streamParse(tar, step);
      assert.equal(p.paths.length, 5);
      sameAsParseTar(p, tar);
    });
  }

  it('B1: a negative size field cannot stall the parser and matches parseTar', { timeout: 5000 }, () => {
    const h = header('top/neg', 0);
    h.write('-0000000005\0', 124, 12);
    const tar2 = Buffer.concat([h, T('x'.repeat(2048)), END]);
    sameAsParseTar(streamParse(tar2, 100), tar2);
    assert.deepEqual(streamParse(tar2, tar2.length).paths, ['neg']);
  });
});

describe('error exits release the connection', () => {
  // stall: after the last chunk the server goes quiet instead of closing, so a
  // body that ends by itself can never stand in for one the code released. The
  // error exits must cancel it; only cancel() frees the pending read.
  function cancellable(gz, step = 100, { stall = false } = {}) {
    const seen = { cancelled: false };
    let off = 0;
    let release;
    const quiet = new Promise((r) => { release = r; });
    const stream = new ReadableStream({
      async pull(ctrl) {
        await new Promise((r) => setImmediate(r));
        if (off >= gz.length) return stall ? quiet : ctrl.close();
        ctrl.enqueue(new Uint8Array(gz.subarray(off, off + step)));
        off += step;
      },
      cancel() { seen.cancelled = true; release(); },
    });
    return { seen, res: { ok: true, status: 200, headers: new Headers(), body: stream } };
  }
  const run = (res) => fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://h.test', fetchImpl: async () => res });

  it('corrupt gzip: the body is cancelled', async () => {
    const { seen, res } = cancellable(Buffer.concat([Buffer.from([0x1f, 0x8b, 8, 0]), crypto.randomBytes(200_000)]), 100, { stall: true });
    await assert.rejects(run(res), /could not be decompressed/);
    assert.equal(seen.cancelled, true);
  });

  it('a parser throw: the body is cancelled', async () => {
    // The archive is incompressible so the body outlasts gunzip's first output.
    // A compressible one (300 KB of 'A' is 384 bytes gzipped) was read to the end
    // before the parser threw whenever zlib's threadpool was busy, so nothing was
    // left to cancel and the assertion failed on a loaded runner. The pool is kept
    // busy here on purpose: that is the condition the merge gate runs under.
    const orig = TarStreamParser.prototype.push;
    TarStreamParser.prototype.push = () => { throw new Error('boom'); };
    for (let i = 0; i < 4; i++) crypto.pbkdf2(Buffer.alloc(8), Buffer.alloc(8), 200_000, 32, 'sha256', () => {});
    try {
      const { seen, res } = cancellable(zlib.gzipSync(tarOf([entry(W + 'a.js', crypto.randomBytes(300_000))])), 50, { stall: true });
      await assert.rejects(run(res), /boom/);
      assert.equal(seen.cancelled, true);
    } finally { TarStreamParser.prototype.push = orig; }
  });

  it('a parser throw after the LAST chunk, then the host goes quiet: the body is still cancelled', { timeout: 10000 }, async () => {
    const orig = TarStreamParser.prototype.push;
    TarStreamParser.prototype.push = () => { throw new Error('boom'); };
    try {
      const gz = zlib.gzipSync(tarOf([entry(W + 'a.js', T('A'))]));
      // one chunk carries the whole archive; the error can only surface after it
      // was delivered (gunzip emits asynchronously) while the body is stalled
      const { seen, res } = cancellable(gz, gz.length, { stall: true });
      await assert.rejects(run(res), /boom/);
      assert.equal(seen.cancelled, true);
    } finally { TarStreamParser.prototype.push = orig; }
  });

  it('the download bound: the body is cancelled', async () => {
    const { seen, res } = cancellable(zlib.gzipSync(crypto.randomBytes(50_000)), 100);
    await assert.rejects(fetchGluecronArchiveSnapshot('o', 'r', 'abc', { baseUrl: 'https://h.test', fetchImpl: async () => res, maxDownloadBytes: 1000 }), /1000-byte/);
    assert.equal(seen.cancelled, true);
  });

  it('control: a clean read does not cancel the body', async () => {
    const { seen, res } = cancellable(zlib.gzipSync(tarOf([entry(W + 'a.js', T('A'))])));
    assert.equal((await run(res)).contents.get('a.js'), 'A');
    assert.equal(seen.cancelled, false);
  });
});
