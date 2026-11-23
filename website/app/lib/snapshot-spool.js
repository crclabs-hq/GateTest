"use strict";

/**
 * Disk spool for a repository snapshot's text: the web process never holds a repository's source in its heap.
 *
 * WHY (measured 2026-11-23): since the engine moved into a child process (#10070) the parse, the retained text and the
 * file map all live in the WEB process, which runs under a 640 MB heap. One Tallrig-sized read (6500 files, 220 MB
 * uncompressed) kept 96 MiB of text as strings: 122 MB of heap after a collection, 220 MB for a pull-request scan
 * that also reads its base, 416 MB for two of those at once, and the web process aborted on the heap limit
 * (Reached heap limit, exit 134, 06:47Z and 07:12Z). The child already reads the files from a workspace on disk; the
 * text only needed to pass through this process on its way there.
 *
 * So the tar parser writes each kept file here as it streams past and keeps METADATA only (path -> id, bytes). A
 * consumer that wants the text reads one file, lazily, and lets it go. Nothing about what is read, skipped or over a
 * cap changes: the same retention budget decides which files are kept (tar-stream-parse.js), only where they live.
 *
 * Lifetime: `dispose()` removes the directory. It is called when the run that used the files ends
 * (`releaseSpoolsOf`, scan-engine-dispatch.ts), by a finalizer if the snapshot is dropped without it, and by the
 * orphan sweep for a process that died mid-scan (scan-memory-live.js, run once per process by cli-engine-runner.js).
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
// Imports here must stay client-safe: gate-verdict.js (a client page's import graph) reaches this file through repo-snapshot.js,
// so it takes only `node:`-prefixed built-ins and no store, db or scan-memory-live import (tests/snapshot-spool.test.js pins it).

/** Symbol key carried (non-enumerable) by every lazy file entry: the spool its text lives in. */
const SPOOL_KEY = Symbol.for("gatetest.snapshot-spool");

const finalizers = new FinalizationRegistry((root) => {
  liveRoots.delete(root);
  try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* error-ok: the orphan sweep removes it */ }
});

// Roots of spools not yet disposed (strings, so a spool the caller dropped can still be finalized): removed when the
// process ends normally, so a clean exit never leaves a repository's text in the temp directory.
const liveRoots = new Set();
let exitHook = false;
function removeLiveRoots() {
  for (const root of liveRoots) {
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* error-ok: the orphan sweep removes it */ }
  }
}

class SnapshotSpool {
  constructor({ dir = os.tmpdir() } = {}) {
    // The time is in the name: the orphan sweep reads the age from it (scan-memory-live.js).
    this.root = fs.mkdtempSync(path.join(dir, `gatetest-spool-${Date.now()}-`));
    this.index = new Map(); // path -> { id, bytes }
    this.disposed = false;
    this.nextId = 0;
    liveRoots.add(this.root);
    if (!exitHook) { exitHook = true; process.on("exit", removeLiveRoots); } // on first use, so merely importing this file does nothing
    finalizers.register(this, this.root, this);
  }

  /** Store one file's bytes under its archive path. Only metadata stays in memory. */
  add(rel, data) {
    if (this.disposed) throw new Error("snapshot spool was disposed");
    const id = this.nextId++;
    fs.writeFileSync(path.join(this.root, String(id)), data);
    this.index.set(rel, { id, bytes: data.length });
  }

  /** The text of one stored file, read now; undefined when the path was never stored. */
  read(rel) {
    const hit = this.index.get(rel);
    if (!hit) return undefined;
    if (this.disposed) throw new Error(`snapshot spool was disposed before ${rel} was read`);
    return fs.readFileSync(path.join(this.root, String(hit.id)), "utf8");
  }

  /** Bytes of text this spool holds (metadata only, no read). */
  totalBytes() {
    let n = 0;
    for (const { bytes } of this.index.values()) n += bytes;
    return n;
  }

  /**
   * An independent spool over the same files, made with hard links (no data is copied; the files are never rewritten),
   * so a cache can hand every reader its own spool: a reader disposing its copy leaves the others and the original intact.
   */
  clone() {
    if (this.disposed) throw new Error("snapshot spool was disposed");
    const copy = new SnapshotSpool({ dir: path.dirname(this.root) });
    try {
      for (const [rel, { id, bytes }] of this.index) {
        const to = path.join(copy.root, String(id));
        try { fs.linkSync(path.join(this.root, String(id)), to); } catch { fs.copyFileSync(path.join(this.root, String(id)), to); }
        copy.index.set(rel, { id, bytes });
      }
      copy.nextId = this.nextId;
    } catch (err) {
      copy.dispose();
      throw err;
    }
    return copy;
  }

  /** The lazy `contents` reader over this spool (the parser needs no import of this module for it). */
  contents() { return new SpoolContents(this); }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    liveRoots.delete(this.root);
    finalizers.unregister(this);
    try { fs.rmSync(this.root, { recursive: true, force: true }); } catch { /* error-ok: the orphan sweep removes it */ }
  }
}

/**
 * The `contents` of a spooled snapshot: the read side of `Map<path, string>` that consumers use (`get`, `has`, `size`,
 * iteration), reading from disk on demand, plus `sizeOf` (bytes, no read) so a caller can tell an empty file from a
 * missing one without loading it.
 */
class SpoolContents {
  constructor(spool) { this.spool = spool; }
  get size() { return this.spool.index.size; }
  has(rel) { return this.spool.index.has(rel); }
  get(rel) { return this.spool.read(rel); }
  sizeOf(rel) { const hit = this.spool.index.get(rel); return hit ? hit.bytes : undefined; }
  keys() { return this.spool.index.keys(); }
  *entries() { for (const rel of this.spool.index.keys()) yield [rel, this.spool.read(rel)]; }
  [Symbol.iterator]() { return this.entries(); }
  dispose() { this.spool.dispose(); }
}

/**
 * A `{ path, content }` entry whose `content` is read from the spool each time it is asked for. Enumerable like a
 * plain property, so a copy or a JSON encoding reads it; carries its spool under SPOOL_KEY.
 */
function lazyFile(rel, spool) {
  const entry = { path: rel };
  Object.defineProperty(entry, "content", { enumerable: true, get: () => spool.read(rel) });
  Object.defineProperty(entry, SPOOL_KEY, { value: spool });
  return entry;
}

/** Dispose every spool the given entries read from (each spool once). Entries that are plain objects have none. */
function releaseSpoolsOf(files) {
  if (!Array.isArray(files)) return 0;
  const seen = new Set();
  for (const f of files) {
    const spool = f && f[SPOOL_KEY];
    if (spool && !seen.has(spool)) { seen.add(spool); spool.dispose(); }
  }
  return seen.size;
}

module.exports = { SnapshotSpool, SpoolContents, lazyFile, releaseSpoolsOf, SPOOL_KEY };
