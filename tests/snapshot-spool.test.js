'use strict';

/**
 * The web process never holds a repository's text in its heap (website/app/lib/snapshot-spool.js).
 *
 * Measured 2026-11-23 under the production heap limit (--max-old-space-size=640), one Tallrig-shaped read (6500 text
 * files, 220 MB uncompressed): 122 MB of retained heap per snapshot, 416 MB for two pull-request scans (head and
 * base each); the web process then died on "Reached heap limit". With the spool: 36 MB for the same two scans.
 *
 * Pinned, each with its control:
 *   A. retained heap: a spooled read of ~40 MB of text keeps almost none of it (heap measured after a collection,
 *      bytes not wall clock); the in-memory read of the same archive keeps it all (positive control: the probe can
 *      see retained text).
 *   B. nothing about coverage changes: paths, skipped reasons, digests, truncation and its warning, and every kept
 *      file's text are identical between the spooled and the in-memory read, for an archive with binary, oversize,
 *      empty, non-ASCII and over-budget files.
 *   D. the client bundle: gate-verdict.js (imported by a 'use client' page) reaches repo-snapshot.js, so nothing it
 *      requires, transitively, may take an unprefixed Node built-in or a database (the merge gate's "Website builds
 *      clean" failed on exactly this, run 3088: Turbopack cannot resolve fs, dns, net, tls or v8 for the browser).
 *   C. lifetime: dispose removes the files, a lazy read after dispose throws (never an empty string), a failed read
 *      leaves nothing behind, releaseSpoolsOf frees each spool once, an orphan older than an hour is swept, and
 *      the engine dispatch releases the files in a finally.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const zlib = require('node:zlib');
const { makeTempDir } = require('./helpers/tmp-dir');
const { loadTsTree } = require('./helpers/load-ts-tree');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { fetchGluecronArchiveSnapshot } = require(lib('repo-snapshot.js'));
const { SnapshotSpool, lazyFile, releaseSpoolsOf } = require(lib('snapshot-spool.js'));
const { sweepOrphanJobDirs } = require(lib('scan-memory-live.js'));

function tarEntry(name, data, type = '0') {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  header.write('0000644\0', 100, 8);
  header.write('0000000\0', 108, 8);
  header.write('0000000\0', 116, 8);
  header.write(data.length.toString(8).padStart(11, '0') + '\0', 124, 12);
  header.write('00000000000\0', 136, 12);
  header.write('        ', 148, 8);
  header.write(type, 156, 1);
  header.write('ustar\0', 257, 6);
  header.write('00', 263, 2);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  const padded = Buffer.alloc(Math.ceil(data.length / 512) * 512, 0);
  data.copy(padded);
  return Buffer.concat([header, padded]);
}
function buildGz(entries, { cut = false } = {}) {
  const parts = entries.map(([name, body]) => tarEntry(name, Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')));
  parts.push(Buffer.alloc(1024, 0));
  const gz = zlib.gzipSync(Buffer.concat(parts));
  return cut ? gz.subarray(0, Math.floor(gz.length / 2)) : gz;
}
function fakeFetch(gz) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => null },
    body: null,
    arrayBuffer: async () => gz.buffer.slice(gz.byteOffset, gz.byteOffset + gz.byteLength),
  });
}
const read = (gz, extra = {}) => fetchGluecronArchiveSnapshot('acme', 'app', 'abc123', { baseUrl: 'http://git.test', token: 'glc_x', fetchImpl: fakeFetch(gz), retry: {}, ...extra });
const spoolDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('gatetest-spool-'));

// A real collection: the heap flag is switched on at run time, never an option of the test runner.
v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc');

function words(n, seed) {
  let s = ''; let x = seed;
  while (s.length < n) { x = (x * 1103515245 + 12345) & 0x7fffffff; s += `w${x.toString(36)} `; }
  return s;
}

describe('A. the parent heap does not hold the repository text', () => {
  const entries = [];
  for (let i = 0; i < 400; i++) entries.push([`app-abc123/src/f${i}.ts`, words(100 * 1024, i + 1)]);
  const gz = buildGz(entries); // ~40 MB of text

  it('a spooled read keeps almost none of its text in the heap; the in-memory read of the same archive keeps all of it', async () => {
    gc();
    const b0 = process.memoryUsage().heapUsed;
    const memSnap = await read(gz, { spool: false });
    gc();
    const memGrown = (process.memoryUsage().heapUsed - b0) / 1048576;
    assert.strictEqual(memSnap.contents.size, 400);
    assert.ok(memGrown > 30, `positive control: the in-memory read must hold ~40 MB of text in the heap, held ${memGrown.toFixed(1)} MB`);

    gc();
    const b1 = process.memoryUsage().heapUsed;
    const spooled = await read(gz);
    gc();
    const grown = (process.memoryUsage().heapUsed - b1) / 1048576;
    try {
      assert.strictEqual(spooled.contents.size, 400, 'every file is kept, on disk');
      assert.ok(!(spooled.contents instanceof Map), 'the text is not in a Map');
      assert.ok(grown < 8, `the spooled read held ${grown.toFixed(1)} MB of heap; it must hold only metadata`);
      assert.ok(spooled.contents.get('src/f7.ts').length > 100000, 'and a read still returns the real text');
    } finally {
      spooled.dispose();
    }
    assert.ok(memSnap.contents.size === 400, 'the in-memory snapshot stayed alive across the measurement');
  });
});

describe('B. coverage is identical whether the text is on disk or in memory', () => {
  const big = 'x'.repeat(2048);
  const entries = [
    ['app-abc123/a.js', 'const a = 1;\n'],
    ['app-abc123/empty.txt', ''],
    ['app-abc123/café.js', '// café üñ ☃\nvar x;\n'],
    ['app-abc123/logo.png', Buffer.from([0x89, 0x50, 0, 1, 2, 3])],
    ['app-abc123/huge.json', big],
    ['app-abc123/b.js', words(900, 1)],
    ['app-abc123/c.js', words(900, 2)],
    ['app-abc123/d.js', words(900, 3)],
  ];
  const gz = buildGz(entries);
  const opts = { maxFileBytes: 1500, maxRetainedBytes: 2500 };

  it('paths, skipped reasons, digests, truncation, warning and every kept file match', async () => {
    const inMem = await read(gz, { ...opts, spool: false });
    const spooled = await read(gz, opts);
    try {
      assert.deepStrictEqual(spooled.paths, inMem.paths);
      assert.deepStrictEqual([...spooled.skipped], [...inMem.skipped]);
      assert.deepStrictEqual([...spooled.digests], [...inMem.digests]);
      assert.deepStrictEqual([...spooled.oversizeDigests], [...inMem.oversizeDigests]);
      assert.deepStrictEqual([...spooled.oversizeSizes], [...inMem.oversizeSizes]);
      assert.strictEqual(spooled.truncated, inMem.truncated);
      assert.strictEqual(spooled.warning, inMem.warning);
      assert.strictEqual(spooled.endMissing, inMem.endMissing);
      assert.strictEqual(inMem.truncated, true, 'control: this archive really does exceed the retention budget');
      assert.ok(inMem.skipped.has('huge.json') && inMem.skipped.has('logo.png'), 'control: oversize and binary are reported');
      assert.deepStrictEqual([...spooled.contents.keys()].sort(), [...inMem.contents.keys()].sort());
      for (const [p, text] of inMem.contents) assert.strictEqual(spooled.contents.get(p), text, p);
      assert.strictEqual(spooled.contents.get('café.js'), '// café üñ ☃\nvar x;\n');
      assert.strictEqual(spooled.contents.sizeOf('empty.txt'), 0, 'an empty file is kept and known to be empty without a read');
      assert.strictEqual(spooled.contents.sizeOf('logo.png'), undefined, 'a file never read has no size here');
    } finally {
      spooled.dispose();
    }
  });

  it('the loader returns the same fileContents, unread counts and truncation either way', async () => {
    const { resultFromSnapshot } = loadTsTree(lib('gluecron-client.ts'));
    const inMem = await read(gz, { ...opts, spool: false });
    const spooled = await read(gz, opts);
    const all = () => true;
    const a = resultFromSnapshot(inMem, 'gluecron-archive', all, undefined, 100, true);
    const b = resultFromSnapshot(spooled, 'gluecron-archive', all, undefined, 100, true);
    try {
      assert.deepStrictEqual(b.fileContents.map((f) => [f.path, f.content]), a.fileContents.map((f) => [f.path, f.content]));
      assert.deepStrictEqual(b.unreadFiles, a.unreadFiles);
      assert.strictEqual(b.truncated, a.truncated);
      assert.strictEqual(b.warning, a.warning);
      assert.deepStrictEqual([...b.digests], [...a.digests]);
      assert.strictEqual(b.digestsComplete, a.digestsComplete);
      assert.strictEqual(b.contentOf('a.js'), 'const a = 1;\n');
      assert.ok(!b.fileContents.some((f) => f.path === 'empty.txt'), 'an empty file is digested, never loaded (as before)');
      assert.strictEqual(typeof b.dispose, 'function');
      assert.strictEqual(a.dispose, undefined, 'an in-memory read has nothing to dispose');
      assert.strictEqual(JSON.parse(JSON.stringify(b.fileContents[0])).content, a.fileContents[0].content, 'a copy or an encoding reads the text');
    } finally {
      b.dispose();
    }
  });
});

describe('C. lifetime', () => {
  it('dispose removes the files; a lazy read after it throws instead of answering empty', () => {
    const spool = new SnapshotSpool();
    spool.add('a.js', Buffer.from('hello'));
    const entry = lazyFile('a.js', spool);
    assert.strictEqual(entry.content, 'hello');
    assert.ok(fs.existsSync(spool.root));
    spool.dispose();
    assert.ok(!fs.existsSync(spool.root));
    assert.throws(() => entry.content, /disposed/);
    spool.dispose(); // idempotent
  });

  it('a read that fails halfway leaves no directory behind', async () => {
    const before = spoolDirs();
    const entries = [];
    for (let i = 0; i < 50; i++) entries.push([`app-abc123/f${i}.js`, words(20000, i + 1)]);
    await assert.rejects(read(buildGz(entries, { cut: true })));
    assert.deepStrictEqual(spoolDirs(), before);
  });

  it('releaseSpoolsOf frees each spool once and ignores plain entries', () => {
    const one = new SnapshotSpool();
    const two = new SnapshotSpool();
    one.add('a', Buffer.from('1')); one.add('b', Buffer.from('2')); two.add('c', Buffer.from('3'));
    const files = [lazyFile('a', one), lazyFile('b', one), lazyFile('c', two), { path: 'plain', content: 'x' }];
    assert.strictEqual(releaseSpoolsOf(files), 2);
    assert.ok(!fs.existsSync(one.root) && !fs.existsSync(two.root));
    assert.strictEqual(releaseSpoolsOf([{ path: 'plain', content: 'x' }]), 0);
    assert.strictEqual(releaseSpoolsOf(undefined), 0);
  });

  it('the orphan sweep removes a spool older than an hour and keeps a fresh one', () => {
    const dir = makeTempDir('gt-spool-sweep-');
    const now = Date.now();
    fs.mkdirSync(path.join(dir, `gatetest-spool-${now - 2 * 3600000}-old`));
    fs.mkdirSync(path.join(dir, `gatetest-spool-${now - 1000}-fresh`));
    assert.strictEqual(sweepOrphanJobDirs({ dir, now }), 1);
    assert.deepStrictEqual(fs.readdirSync(dir), [`gatetest-spool-${now - 1000}-fresh`]);
  });

  it('the engine dispatch releases the files in a finally, whatever the run returns', () => {
    const src = fs.readFileSync(lib('scan-engine-dispatch.ts'), 'utf8');
    const m = /export async function runEngineForTier\([^)]*\)[^{]*\{([\s\S]*?)\n\}/.exec(src);
    assert.ok(m, 'runEngineForTier is the wrapper');
    assert.match(m[1], /try \{[\s\S]*runEngineForTierInner\(input\)[\s\S]*\} finally \{\s*releaseSpoolsOf\(input\.fileContents\);/);
  });
});

/** Every relative file `entry` requires, transitively, with the bare module ids each file requires. */
function requireGraph(entry) {
  const seen = new Map();
  const walk = (file) => {
    if (seen.has(file)) return;
    const src = fs.readFileSync(file, 'utf8');
    const ids = [...src.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1]);
    seen.set(file, ids);
    for (const id of ids) {
      if (!id.startsWith('.')) continue;
      const base = path.resolve(path.dirname(file), id);
      const next = [base, `${base}.js`, `${base}.ts`].find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
      if (next) walk(next);
    }
  };
  walk(entry);
  return seen;
}
// The built-ins the browser bundle cannot resolve (crypto and path have a bundler shim and are already imported bare).
const NO_BROWSER_SHIM = new Set(['fs', 'os', 'v8', 'net', 'tls', 'dns', 'child_process', 'worker_threads', 'http', 'https', 'stream', 'zlib']);
const unprefixedBuiltins = (ids) => ids.filter((id) => NO_BROWSER_SHIM.has(id));

describe('D. the snapshot readers stay out of the browser bundle\'s trouble', () => {
  it('nothing repo-snapshot.js requires takes an unprefixed Node built-in or reaches the database', () => {
    const graph = requireGraph(lib('repo-snapshot.js'));
    assert.ok(graph.has(lib('snapshot-spool.js')) && graph.has(lib('tar-stream-parse.js')), 'control: the walk reaches the spool and the parser');
    const bad = [];
    for (const [file, ids] of graph) {
      for (const id of unprefixedBuiltins(ids)) bad.push(`${path.basename(file)} requires ${id}`);
      for (const id of ids) if (/db-driver|scan-queue-store|scan-memory-live|^pg$/.test(id)) bad.push(`${path.basename(file)} requires ${id}`);
    }
    assert.deepStrictEqual(bad, []);
  });

  it('control: the same walk does flag a module that takes fs unprefixed (scan-memory-live.js)', () => {
    const graph = requireGraph(lib('scan-memory-live.js'));
    const found = [...graph.values()].flatMap(unprefixedBuiltins);
    assert.ok(found.includes('fs'), 'the probe can see an unprefixed fs');
  });
});
