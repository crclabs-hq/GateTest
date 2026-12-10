"use strict";

/**
 * Incremental tar reader for the Merjax/Gluecron archive path.
 *
 * `parseTar` (repo-snapshot.js) needs the whole uncompressed archive in one
 * Buffer. A large repository (measured 2026-11-15: 109.8 MiB uncompressed,
 * mostly PNG screenshots) cannot be held that way, so this parser takes the
 * decompressed bytes in chunks of any size, splits 512-byte blocks across chunk
 * boundaries, and never buffers a file it will not keep: a file over
 * `maxFileBytes` is skipped as it streams past.
 *
 * Same semantics as parseTar: GNU `L` long names, PAX `x` path (`g` ignored),
 * ustar prefix, regular files only, the top-level directory dropped, every
 * regular file listed in `paths`, contents kept for non-binary files within the
 * size bounds. Plus ADR-010 path safety (`unsafeArchiveEntryReason` in
 * `scan-git-hardening.js`): an entry whose path is absolute/drive-prefixed,
 * holds a `..` segment, a NUL, or exceeds 4096 bytes is neither listed nor kept.
 */

const crypto = require("node:crypto");
const {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_LOCKFILE_BYTES,
  DEFAULT_LOCKFILE_BUDGET_BYTES,
  isLockfilePath,
  createLockfileTextBudget,
} = require("./snapshot-limits");
const { unsafeArchiveEntryReason } = require("./scan-git-hardening");

const BLOCK = 512;
const MAX_META_BYTES = 64 * 1024; // a long-name / PAX record over this is ignored (its path is lost; the entry keeps its header name)
const DEFAULT_MAX_ENTRIES = 200_000; // hard upper bound on tar entries to prevent entry-count OOM bombs
const DEFAULT_MAX_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MiB default cap on in-memory retained UTF-8 text

/** Resolve the per-file byte cap for lockfiles (positive finite integer). */
function resolveMaxLockfileBytes(maxLockfileBytes, maxFileBytes) {
  const base = typeof maxFileBytes === "number" && Number.isFinite(maxFileBytes) && maxFileBytes > 0
    ? Math.floor(maxFileBytes)
    : DEFAULT_MAX_FILE_BYTES;
  if (maxLockfileBytes !== undefined) {
    return typeof maxLockfileBytes === "number" && Number.isFinite(maxLockfileBytes) && maxLockfileBytes > 0
      ? Math.floor(maxLockfileBytes)
      : Math.max(base, DEFAULT_MAX_LOCKFILE_BYTES);
  }
  return Math.max(base, DEFAULT_MAX_LOCKFILE_BYTES);
}

/** Resolve the per-scan cumulative lockfile-text budget (default 48 MiB, GT-F.313). */
function resolveMaxLockfileBudgetBytes(maxLockfileBudgetBytes) {
  return typeof maxLockfileBudgetBytes === "number" && Number.isSafeInteger(maxLockfileBudgetBytes) && maxLockfileBudgetBytes > 0
    ? maxLockfileBudgetBytes
    : DEFAULT_LOCKFILE_BUDGET_BYTES;
}

/** Resolve the in-memory retained heap budget (positive finite integer). */
function resolveMaxTotalBytes(maxTotalBytes, maxRetainedBytes) {
  if (maxTotalBytes !== undefined) {
    return typeof maxTotalBytes === "number" && Number.isInteger(maxTotalBytes) && maxTotalBytes > 0
      ? maxTotalBytes
      : DEFAULT_MAX_TOTAL_BYTES;
  }
  if (typeof maxRetainedBytes === "number" && Number.isFinite(maxRetainedBytes) && maxRetainedBytes > 0) {
    return Math.floor(maxRetainedBytes);
  }
  return DEFAULT_MAX_TOTAL_BYTES;
}

/** Read a NUL-terminated ASCII field from a tar header. */
function field(buf, off, len) {
  const end = buf.indexOf(0, off);
  const stop = end === -1 || end > off + len ? off + len : end;
  return buf.toString("utf8", off, stop);
}

function octal(buf, off, len) {
  const raw = field(buf, off, len).trim();
  if (!raw) return 0;
  const n = parseInt(raw, 8);
  return Number.isFinite(n) ? n : 0;
}

function looksBinary(buf) {
  const probe = buf.subarray(0, Math.min(buf.length, 8192));
  return probe.indexOf(0) !== -1;
}

/** A relative archive path that may be listed (ADR-010: single definition in scan-git-hardening.js). */
function isSafeRelativePath(rel) {
  return unsafeArchiveEntryReason(rel) === null;
}

class TarStreamParser {
  /**
   * `onlyPaths` (a Set): a targeted re-read. Only those paths are kept, with no retention budget (each is still
   * bounded by `maxFileBytes`); every other file streams past unread.
   * Every non-binary file within `maxFileBytes` is DIGESTED whether or not its text is kept (`digests`), so the
   * retention budget (`maxFiles`, `maxRetainedBytes`) bounds memory and never the answer to "which files differ".
   */
  constructor({ maxFileBytes = DEFAULT_MAX_FILE_BYTES, maxLockfileBytes, maxLockfileBudgetBytes, maxFiles, maxRetainedBytes, maxTotalBytes, maxEntries = DEFAULT_MAX_ENTRIES, onlyPaths = null, spool = null } = {}) {
    // With a `spool` (snapshot-spool.js) a kept file is written to disk as it finishes and `contents` is the lazy
    // reader over it: the retention budget below is unchanged, the text just never sits in this process's heap.
    this.spool = spool;
    this.onlyPaths = onlyPaths;
    this.digests = new Map();
    this.maxFileBytes = maxFileBytes;
    this.maxLockfileBytes = resolveMaxLockfileBytes(maxLockfileBytes, maxFileBytes);
    this.maxLockfileBudgetBytes = resolveMaxLockfileBudgetBytes(maxLockfileBudgetBytes);
    this.lockfileBudget = createLockfileTextBudget({ maxBytes: this.maxLockfileBudgetBytes });
    this.maxFiles = maxFiles;
    this.maxRetainedBytes = maxRetainedBytes;
    this.hasMaxRetainedBytes = typeof maxRetainedBytes === "number" && Number.isFinite(maxRetainedBytes) && maxRetainedBytes > 0;
    this.explicitMaxTotalBytes = maxTotalBytes !== undefined;
    this.maxTotalBytes = resolveMaxTotalBytes(maxTotalBytes, maxRetainedBytes);
    this.maxEntries = maxEntries;
    this.contents = spool ? spool.contents() : new Map();
    this.paths = [];
    // Listed but never read, with the reason (as parseTar's `skipped`): "oversize" | "binary" | "heap-budget".
    this.skipped = new Map();
    // sha256 of each oversize file, hashed as it streams past (never buffered), so an edit to a file
    // over the per-file limit is a changed-and-unread path rather than an invisible one.
    this.oversizeDigests = new Map();
    this.oversizeSizes = new Map(); // bytes of each digested oversize file (the bounded changed-file read plans from it)
    this.truncated = false;
    this.truncatedBy = null; // "files" | "bytes"
    this.heapBudgetHit = false;
    this.retainedBytes = 0; // bytes retained in-memory in `contents` Map (excludes disk-spooled files)
    this.spooledBytes = 0; // bytes written to disk spool (tracked separately for maxRetainedBytes)
    this.longName = null;
    this.paxPath = null;
    this.head = Buffer.alloc(0); // partial header block
    this.cur = null; // entry whose data is streaming: { remaining, pad, kind, name, chunks }
    this.ended = false;
    // Set by finish(): the stream stopped at an entry boundary with no end-of-archive blocks. The files read are real,
    // but the archive may have been cut, so a file absent from it proves nothing.
    this.endMissing = false;
  }

  push(chunk) {
    let buf = chunk;
    while (buf.length > 0 && !this.ended) {
      const before = buf.length;
      buf = this.cur ? this.consumeData(buf) : this.consumeHeader(buf);
      // A pass that eats nothing would spin forever (and starve the abort timer).
      if (buf.length === before && !this.ended) throw new Error("tar stream ended early or is malformed");
    }
  }

  /** Throws when the stream stopped inside a header or a file; flags `endMissing` when it stopped between entries without the end blocks. */
  finish() {
    if (this.ended) return;
    if (this.cur || this.head.length > 0) throw new Error("tar stream ended early (cut off inside an entry)");
    this.endMissing = true;
  }

  consumeHeader(buf) {
    const need = BLOCK - this.head.length;
    const take = buf.subarray(0, need);
    this.head = this.head.length ? Buffer.concat([this.head, take]) : Buffer.from(take);
    if (this.head.length < BLOCK) return buf.subarray(take.length);
    const header = this.head;
    this.head = Buffer.alloc(0);
    this.startEntry(header);
    return buf.subarray(take.length);
  }

  startEntry(header) {
    if (header.every((b) => b === 0)) { this.ended = true; return; }
    let size = octal(header, 124, 12);
    if (!Number.isFinite(size) || size < 0) size = 0; // as parseTar effectively does; never stall the parser
    const type = String.fromCharCode(header[156] || 48);
    let name = field(header, 0, 100);
    if (field(header, 257, 6).startsWith("ustar")) {
      const prefix = field(header, 345, 155);
      if (prefix) name = `${prefix}/${name}`;
    }
    const pad = (BLOCK - (size % BLOCK)) % BLOCK;
    if (type === "L" || type === "x" || type === "g") {
      const keep = size <= MAX_META_BYTES && type !== "g";
      this.cur = { remaining: size, pad, kind: keep ? "meta" : "skip", type, chunks: [] };
    } else {
      this.cur = this.regularEntry(type, name, size, pad);
    }
    if (size === 0 && pad === 0) this.finishEntry();
  }

  regularEntry(type, name, size, pad) {
    if (this.longName) { name = this.longName; this.longName = null; }
    if (this.paxPath) { name = this.paxPath; this.paxPath = null; }
    const skip = { remaining: size, pad, kind: "skip", chunks: [] };
    if (type !== "0" && type !== "\0" && type !== "7") return skip;
    if (unsafeArchiveEntryReason(name) !== null) return skip;
    const slash = name.indexOf("/");
    const rel = slash === -1 ? name : name.slice(slash + 1);
    if (!rel || !isSafeRelativePath(rel)) return skip;
    if (this.paths.length >= this.maxEntries) {
      throw new Error(`tar archive exceeded the ${this.maxEntries}-entry limit`);
    }
    this.paths.push(rel);
    if (size > this.fileByteLimit(rel)) {
      this.skipped.set(rel, "oversize");
      return { ...skip, kind: "hash", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
    }
    if (this.onlyPaths) {
      if (!this.onlyPaths.has(rel)) return skip;
      if (this.explicitMaxTotalBytes && !this.spool && this.retainedBytes + size > this.maxTotalBytes) {
        return { ...skip, kind: "heap-skip", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
      }
      if (!this.lockfileBudget.admit(rel, size).admitted) {
        return { ...skip, kind: "lockfile-budget-skip", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
      }
      return { ...skip, kind: "file", name: rel, keep: true };
    }
    // Streamed and digested either way; kept only while the budget allows.
    const decision = this.keepDecision(size);
    if (decision === "heap-budget") {
      return { ...skip, kind: "heap-skip", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
    }
    if (decision === "skip") {
      return { ...skip, kind: "digest-skip", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
    }
    if (!this.lockfileBudget.admit(rel, size).admitted) {
      return { ...skip, kind: "lockfile-budget-skip", name: rel, size, hash: crypto.createHash("sha256"), probe: Buffer.alloc(0) };
    }
    return { ...skip, kind: "file", name: rel, keep: true };
  }

  /** Per-file byte cap: lockfiles use `maxLockfileBytes` (default 16 MiB); all other files stay at `maxFileBytes`. */
  fileByteLimit(rel) {
    return isLockfilePath(rel) ? this.maxLockfileBytes : this.maxFileBytes;
  }

  /** Decide whether another text entry of `size` bytes may be retained: "keep" | "skip" | "heap-budget". */
  keepDecision(size) {
    if (this.contents.size >= this.maxFiles) { this.markTruncated("files"); return "skip"; }
    if (this.hasMaxRetainedBytes && this.retainedBytes + this.spooledBytes + size > this.maxRetainedBytes) {
      this.markTruncated("bytes");
      return "skip";
    }
    if (!this.spool && this.retainedBytes + size > this.maxTotalBytes) return "heap-budget";
    return "keep";
  }

  /** Whether another text file of up to `size` bytes may be retained. */
  mayKeep(size) {
    return this.keepDecision(size) === "keep";
  }

  markTruncated(by) {
    this.truncated = true;
    if (!this.truncatedBy) this.truncatedBy = by;
  }

  consumeData(buf) {
    const cur = this.cur;
    const n = Math.min(cur.remaining, buf.length);
    if (n > 0) {
      if (cur.kind === "hash" || cur.kind === "heap-skip" || cur.kind === "digest-skip" || cur.kind === "lockfile-budget-skip") {
        cur.hash.update(buf.subarray(0, n));
        if (cur.probe.length < 8192) cur.probe = Buffer.concat([cur.probe, buf.subarray(0, Math.min(n, 8192 - cur.probe.length))]);
      }
      else if (cur.kind !== "skip") cur.chunks.push(Buffer.from(buf.subarray(0, n)));
      cur.remaining -= n;
      buf = buf.subarray(n);
    }
    if (cur.remaining === 0 && buf.length > 0 && cur.pad > 0) {
      const p = Math.min(cur.pad, buf.length);
      cur.pad -= p;
      buf = buf.subarray(p);
    }
    if (cur.remaining === 0 && cur.pad === 0) this.finishEntry();
    return buf;
  }

  finishEntry() {
    const cur = this.cur;
    this.cur = null;
    if (cur.kind === "skip") return;
    if (cur.kind === "hash") {
      // A binary oversize file is never a changed-text candidate: no digest, listed as binary.
      if (looksBinary(cur.probe)) { this.skipped.set(cur.name, "binary"); return; }
      this.oversizeDigests.set(cur.name, cur.hash.digest("hex"));
      this.oversizeSizes.set(cur.name, cur.size);
      return;
    }
    if (cur.kind === "heap-skip") {
      if (looksBinary(cur.probe)) { this.skipped.set(cur.name, "binary"); return; }
      this.digests.set(cur.name, cur.hash.digest("hex"));
      this.skipped.set(cur.name, "heap-budget");
      this.heapBudgetHit = true;
      this.markTruncated("bytes");
      return;
    }
    if (cur.kind === "lockfile-budget-skip") {
      if (looksBinary(cur.probe)) { this.skipped.set(cur.name, "binary"); return; }
      this.digests.set(cur.name, cur.hash.digest("hex"));
      this.skipped.set(cur.name, "lockfile-budget");
      this.markTruncated("lockfile-budget");
      return;
    }
    if (cur.kind === "digest-skip") {
      if (looksBinary(cur.probe)) { this.skipped.set(cur.name, "binary"); return; }
      this.digests.set(cur.name, cur.hash.digest("hex"));
      return;
    }
    const data = Buffer.concat(cur.chunks);
    if (cur.kind === "file") {
      if (looksBinary(data)) { this.skipped.set(cur.name, "binary"); return; }
      if (!this.spool && cur.keep && (!this.onlyPaths || this.explicitMaxTotalBytes) && this.retainedBytes + data.length > this.maxTotalBytes) {
        this.digests.set(cur.name, crypto.createHash("sha256").update(data).digest("hex"));
        this.skipped.set(cur.name, "heap-budget");
        this.heapBudgetHit = true;
        this.markTruncated("bytes");
        return;
      }
      const text = data.toString("utf8");
      this.digests.set(cur.name, crypto.createHash("sha256").update(text).digest("hex"));
      if (!cur.keep) return;
      if (this.spool) {
        this.spool.add(cur.name, data);
        this.spooledBytes += data.length;
      } else {
        this.contents.set(cur.name, text);
        this.retainedBytes += data.length;
      }
      return;
    }
    if (cur.type === "L") { this.longName = data.toString("utf8").replace(/\0+$/, ""); return; }
    const m = /(?:^|\n)\d+ path=([^\n]*)/.exec(data.toString("utf8"));
    if (m) this.paxPath = m[1];
  }
}

/**
 * The ONE decision on whether a snapshot's digests cover the whole repository (gluecron-client.ts uses it).
 * Not complete when a retention cap dropped files (`truncated`) or when a streamed archive had no end-of-archive
 * blocks (`endMissing`: possibly cut at an entry boundary). `streamed` = the reader digested every file it saw.
 */
function snapshotDigestsComplete(snap, streamed) {
  if (snap.endMissing === true) return false;
  return streamed ? true : !snap.truncated;
}

module.exports = {
  TarStreamParser,
  snapshotDigestsComplete,
  resolveMaxLockfileBytes,
  resolveMaxLockfileBudgetBytes,
  field,
  octal,
  looksBinary,
  isSafeRelativePath,
  BLOCK,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_MAX_TOTAL_BYTES,
  DEFAULT_MAX_LOCKFILE_BYTES,
  DEFAULT_LOCKFILE_BUDGET_BYTES,
};
