// =============================================================================
// SAFE-FS — defensive filesystem helpers
// =============================================================================
// Phase 6 launch hardening (gaps 2 / 3 / 6 / 7 from the audit):
//
//   - Cap file size before readFileSync — minified bundles or accidental
//     2GB log files crash the runner with OOM today
//   - Trap EACCES / EPERM / EISDIR / ENOENT — one unreadable file currently
//     kills an entire scan
//   - Detect non-utf8 encodings (UTF-16 / Latin-1 / binary mistaken-for-text)
//     so modules don't generate garbage findings against random byte streams
//   - Walk a directory with built-in skips (node_modules / .git / dist / etc),
//     a max-files ceiling, a max-depth ceiling, a per-file size cap, and
//     graceful per-entry error handling
//
// Every helper is a pure function. No side effects beyond reading the FS.
// All errors are converted into return values so callers don't have to wrap
// every call in try/catch.
// =============================================================================

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');

// 1MB default — covers 99% of source files; bundles / minified output that
// blow past this are exactly what we want to skip anyway.
const DEFAULT_MAX_BYTES = 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const O_NONBLOCK = fs.constants.O_NONBLOCK || 0;

// 5000 default — most real codebases have far fewer source files. Enterprise
// monorepos can override per-module via { maxFiles }.
const DEFAULT_MAX_FILES = 5000;

// 25 default — deeper than any healthy import structure but bounded against
// symlink loops and pathological recursion.
const DEFAULT_MAX_DEPTH = 25;

// One definition of what a walk skips (src/core/walk-excludes.js). The copy
// this replaces also skipped a directory named `env` — a Python virtualenv
// convention, but also a real source directory in many repositories.
const { WALK_EXCLUDE_SET: DEFAULT_SKIP_DIRS } = require('./walk-excludes');

// =============================================================================
// Encoding detection
// =============================================================================

/**
 * Return one of: "utf-8", "utf-16-le", "utf-16-be", "binary", "ascii"
 * Heuristic — looks at the first 512 bytes for BOMs and high-byte density.
 */
function detectEncoding(buffer) {
  if (!buffer || buffer.length === 0) return 'utf-8';
  // BOM markers
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return 'utf-8';
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) return 'utf-16-le';
  if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) return 'utf-16-be';

  // Sample first 512 bytes
  const sampleSize = Math.min(buffer.length, 512);
  let nullBytes = 0;
  let highBytes = 0;
  for (let i = 0; i < sampleSize; i++) {
    const b = buffer[i];
    if (b === 0) nullBytes++;
    else if (b >= 0x80) highBytes++;
  }

  // Lots of nulls = likely binary or UTF-16 without BOM
  if (nullBytes > sampleSize * 0.05) return 'binary';
  // Pure ASCII (no high bytes)
  if (highBytes === 0) return 'ascii';
  // High bytes present — assume utf-8 (validated by Buffer.toString failure path
  // in the caller if it's actually invalid)
  return 'utf-8';
}

// =============================================================================
// safeReadFile
// =============================================================================

/**
 * Read a file with full error handling.
 *
 * @param {string} filePath
 * @param {object} [opts]
 * @param {number} [opts.maxBytes] — cap, file truncated to this size
 * @returns {{ ok: boolean, content?: string, encoding?: string, reason?: string, size?: number }}
 */
function safeReadFile(filePath, opts = {}) {
  const maxBytes = typeof opts.maxBytes === 'number' ? opts.maxBytes : DEFAULT_MAX_BYTES;

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return { ok: false, reason: errorReason(err) };
  }

  if (stat.isDirectory()) return { ok: false, reason: 'is-directory' };
  if (!stat.isFile()) return { ok: false, reason: 'not-a-file' };

  if (stat.size > maxBytes) {
    return { ok: false, reason: 'too-large', size: stat.size };
  }

  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (err) {
    return { ok: false, reason: errorReason(err) };
  }

  const encoding = detectEncoding(buffer);
  if (encoding === 'binary') {
    return { ok: false, reason: 'binary', size: stat.size };
  }

  let content;
  if (encoding === 'utf-16-le' || encoding === 'utf-16-be') {
    // Convert by byte-swap then utf-16le decode (Node only natively decodes utf-16le)
    let decodable = buffer;
    if (encoding === 'utf-16-be') {
      decodable = Buffer.alloc(buffer.length);
      for (let i = 0; i < buffer.length - 1; i += 2) {
        decodable[i] = buffer[i + 1];
        decodable[i + 1] = buffer[i];
      }
    }
    content = decodable.toString('utf16le');
    // Strip BOM if present after decode
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  } else {
    content = buffer.toString('utf-8');
    if (content.charCodeAt(0) === 0xfeff) content = content.slice(1);
  }

  return { ok: true, content, encoding, size: stat.size };
}

function errorReason(err) {
  if (!err || !err.code) return 'unknown';
  switch (err.code) {
    case 'EACCES':
    case 'EPERM':
      return 'permission-denied';
    case 'ENOENT':
      return 'not-found';
    case 'EISDIR':
      return 'is-directory';
    case 'EMFILE':
    case 'ENFILE':
      return 'file-handle-exhausted';
    case 'ELOOP':
      return 'symlink-loop';
    default:
      return err.code;
  }
}

// =============================================================================
// walkFiles — bounded directory walker
// =============================================================================

/**
 * Walk a directory tree.
 *
 * @param {string} root — absolute or repo-relative directory to walk
 * @param {object} [opts]
 * @param {Set<string>} [opts.skipDirs] — directory NAMES (not paths) to skip
 * @param {number} [opts.maxFiles] — total file ceiling (default 5000)
 * @param {number} [opts.maxDepth] — recursion depth ceiling (default 25)
 * @param {(relPath: string) => boolean} [opts.filter] — return true to keep
 *   (called BEFORE size/encoding checks; cheap path-based prefilter)
 * @returns {{ files: string[], skipped: { path: string, reason: string }[],
 *             truncatedAt: number | null }}
 */
function walkFiles(root, opts = {}) {
  const skipDirs = opts.skipDirs instanceof Set ? opts.skipDirs : DEFAULT_SKIP_DIRS;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const userFilter = typeof opts.filter === 'function' ? opts.filter : () => true;

  // Optional gitignore-respect — built lazily so the cost is zero when the
  // caller doesn't need it.
  let ignoreMatcher = null;
  if (opts.respectGitignore) {
    // Delayed require to avoid a circular dep
    const { buildIgnoreMatcher } = require('./gitignore');
    ignoreMatcher = buildIgnoreMatcher(root);
  }

  const filter = (rel) => {
    if (ignoreMatcher && ignoreMatcher(rel, false)) return false;
    return userFilter(rel);
  };

  const files = [];
  const skipped = [];
  let truncatedAt = null;

  // Iterative BFS so we don't blow the stack on deep trees
  const queue = [{ dir: root, depth: 0 }];
  const visitedRealPaths = new Set();

  while (queue.length > 0) {
    if (files.length >= maxFiles) {
      truncatedAt = files.length;
      break;
    }

    const { dir, depth } = queue.shift();
    if (depth > maxDepth) {
      skipped.push({ path: dir, reason: 'max-depth' });
      continue;
    }

    // Symlink-loop protection via realpath
    let realDir;
    try {
      realDir = fs.realpathSync(dir);
    } catch (err) {
      skipped.push({ path: dir, reason: errorReason(err) });
      continue;
    }
    if (visitedRealPaths.has(realDir)) continue;
    visitedRealPaths.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      skipped.push({ path: dir, reason: errorReason(err) });
      continue;
    }

    for (const entry of entries) {
      if (files.length >= maxFiles) {
        truncatedAt = files.length;
        break;
      }
      const full = path.join(dir, entry.name);
      const rel = repoRelative(root, full);

      if (entry.isDirectory()) {
        if (skipDirs.has(entry.name)) continue;
        if (entry.name.startsWith('.') && entry.name !== '.github' && entry.name !== '.husky') {
          // dotdirs default-skip, except a handful that carry signal
          continue;
        }
        queue.push({ dir: full, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (!filter(rel)) continue;
        files.push(full);
      } else if (entry.isSymbolicLink()) {
        // Resolve once and re-classify
        try {
          const linkStat = fs.statSync(full);
          if (linkStat.isFile() && filter(rel)) files.push(full);
          else if (linkStat.isDirectory() && !skipDirs.has(entry.name)) {
            queue.push({ dir: full, depth: depth + 1 });
          }
        } catch (err) {
          skipped.push({ path: full, reason: errorReason(err) });
        }
      }
      // Anything else (sockets, fifos, char devs) is silently ignored
    }
  }

  return { files, skipped, truncatedAt };
}

// =============================================================================
// Convenience: read every text file in a directory, capped + safe
// =============================================================================

/**
 * Walk + read in one pass. Returns ONLY successfully-read text files.
 *
 * @param {string} root
 * @param {object} [opts] — passed to walkFiles + safeReadFile
 * @returns {{
 *   files: { path: string, relativePath: string, content: string, encoding: string }[],
 *   skipped: { path: string, reason: string }[],
 *   truncatedAt: number | null
 * }}
 */
function readTextFiles(root, opts = {}) {
  const walk = walkFiles(root, opts);
  const out = [];
  const skipped = [...walk.skipped];

  for (const file of walk.files) {
    const r = safeReadFile(file, opts);
    if (r.ok) {
      out.push({
        path: file,
        relativePath: repoRelative(root, file),
        content: r.content,
        encoding: r.encoding,
      });
    } else {
      skipped.push({ path: file, reason: r.reason });
    }
  }

  return { files: out, skipped, truncatedAt: walk.truncatedAt };
}

// =============================================================================
// readRegularFileNoFollow — canonical O_NOFOLLOW bounded regular-file reader
// =============================================================================

/**
 * Read a regular file without following symlinks, enforcing a byte cap (fstat
 * pre-check + bounded chunked read against growing-file TOCTOU) and optional
 * canonical root-directory containment.
 */
function readRegularFileNoFollow(filePath, maxBytes = DEFAULT_MAX_BYTES, rootPrefix = null) {
  if (typeof filePath !== 'string' || !filePath.trim() || filePath.includes('\0')) {
    return { ok: false, code: 'EINVAL', reason: 'invalid-path' };
  }
  if (typeof maxBytes !== 'number' || !Number.isFinite(maxBytes) || maxBytes < 0) {
    return { ok: false, code: 'EINVAL', reason: 'invalid-max-bytes' };
  }
  let absRoot = null;
  let realRoot = null;
  if (rootPrefix !== null && rootPrefix !== undefined) {
    if (typeof rootPrefix !== 'string' || !rootPrefix.trim() || rootPrefix.includes('\0')) {
      return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
    }
    absRoot = path.resolve(rootPrefix);
    try {
      realRoot = fs.realpathSync(absRoot);
      if (!fs.statSync(realRoot).isDirectory()) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
    } catch (err) {
      void err; /* error-ok: missing or unreadable rootPrefix fails closed */
      return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
    }
  }

  const resolved = path.resolve(filePath);
  if (!O_NOFOLLOW) {
    try {
      if (fs.lstatSync(resolved).isSymbolicLink()) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    } catch (err) {
      const code = (err && err.code) || 'EIO';
      return { ok: false, code, reason: code === 'ENOENT' ? 'not-found' : `read-error:${code}` };
    }
  }

  let fd = null;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not-regular-file' };
    if (realRoot) {
      const sepRoot = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
      const real = fs.realpathSync(resolved);
      if (!real.startsWith(sepRoot)) return { ok: false, code: 'EACCES', reason: 'path-escape-refused' };
      const rel = path.relative(absRoot, resolved);
      const expected = rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
        ? path.join(realRoot, rel) : resolved;
      if (real !== expected) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
      const realSt = fs.statSync(real);
      if (realSt.dev !== st.dev || realSt.ino !== st.ino) return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    }
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large', size: st.size };

    const maxRead = maxBytes + 1;
    const scratch = Buffer.allocUnsafe(Math.min(65536, Math.max(4096, st.size + 1), maxRead));
    const chunks = [];
    let total = 0;
    while (total < maxRead) {
      const n = fs.readSync(fd, scratch, 0, Math.min(scratch.length, maxRead - total), null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { ok: false, code: 'EFBIG', reason: 'file-too-large', size: total };
      chunks.push(Buffer.from(scratch.subarray(0, n)));
    }
    const buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return { ok: true, content: buffer.toString('utf8'), buffer, size: buffer.length, bytes: buffer.length };
  } catch (err) {
    const code = (err && err.code) || 'EIO';
    if (code === 'ELOOP' || code === 'EMLINK') return { ok: false, code: 'ELOOP', reason: 'symlink-refused' };
    if (code === 'EISDIR') return { ok: false, code, reason: 'not-regular-file' };
    if (code === 'ENOENT') return { ok: false, code, reason: 'not-found' };
    return { ok: false, code, reason: `read-error:${code}` };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; /* error-ok: fd cleanup */ } }
  }
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_DEPTH,
  DEFAULT_SKIP_DIRS,
  detectEncoding,
  errorReason,
  safeReadFile,
  readRegularFileNoFollow,
  walkFiles,
  readTextFiles,
};
