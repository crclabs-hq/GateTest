'use strict';

/**
 * Deterministic SHA-256 Content-Hash Incremental Cache (`content-hash-cache.js`).
 *
 * Keyed by `sha256(engineVersion + "\0" + proverKey + "\0" + fileContent)`.
 * Uses atomic `O_RDONLY | O_NOFOLLOW` + `fstatSync` reads (zero TOCTOU) and
 * atomic temp-file + `renameSync` persistence, with bounded LRU eviction
 * (`MAX_ENTRIES = 50000`) and fail-safe schema validation (corrupted or
 * incompatible cache files degrade cleanly to a cold cache, never crashing).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const CACHE_SCHEMA_VERSION = 1;
const MAX_ENTRIES = 50000;
const MAX_CACHE_BYTES = 64 * 1024 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

/**
 * Compute deterministic SHA-256 cache key for a single file + prover tuple.
 * @param {string} engineVersion
 * @param {string} proverKey
 * @param {string|Buffer} fileContent
 * @returns {string}
 */
function hashFileContent(engineVersion, proverKey, fileContent) {
  const hash = crypto.createHash('sha256');
  hash.update(String(engineVersion || '0'), 'utf8');
  hash.update('\0', 'utf8');
  hash.update(String(proverKey || ''), 'utf8');
  hash.update('\0', 'utf8');
  if (Buffer.isBuffer(fileContent)) {
    hash.update(fileContent);
  } else {
    hash.update(String(fileContent ?? ''), 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Atomically read a regular file without following symlinks (zero TOCTOU).
 * @param {string} filePath
 * @param {number} maxBytes
 * @returns {{ ok: true, content: string } | { ok: false, code: string, reason: string }}
 */
function readRegularFileAtomic(filePath, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_OPEN';
    return { ok: false, code, reason: `open failed (${code}): ${err.message}` };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, code: 'ENOTFILE', reason: 'cache path is not a regular file' };
    }
    if (stat.size > maxBytes) {
      return { ok: false, code: 'EFBIG', reason: `cache file exceeds ${maxBytes} byte cap` };
    }
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    const code = err && err.code ? err.code : 'ERR_READ';
    return { ok: false, code, reason: `read failed (${code}): ${err.message}` };
  } finally {
    try {
      fs.closeSync(fd);
    } catch (closeErr) {
      void closeErr;
    }
  }
}

/**
 * Atomically persist UTF-8 text via sibling temp file + `renameSync`.
 * @param {string} filePath
 * @param {string} content
 * @returns {string}
 */
function writeTextAtomic(filePath, content) {
  const abs = path.resolve(filePath);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  const suffix = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  const tmp = `${abs}.tmp.${suffix}`;
  try {
    fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, abs);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (cleanupErr) {
      err.cleanupError = cleanupErr.message;
    }
    throw err;
  }
  return abs;
}

function normalizeEntryValue(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const findings = Array.isArray(raw.findings) ? raw.findings : [];
  const notChecked = Array.isArray(raw.notChecked) ? raw.notChecked : [];
  return { findings, notChecked };
}

class ContentHashCache {
  /**
   * @param {{ maxEntries?: number, schemaVersion?: number }} [options]
   */
  constructor(options = {}) {
    const requestedMax = Number(options.maxEntries);
    this.maxEntries = Number.isFinite(requestedMax) && requestedMax >= 1
      ? Math.min(Math.floor(requestedMax), MAX_ENTRIES)
      : MAX_ENTRIES;
    this.schemaVersion = Number.isInteger(options.schemaVersion)
      ? options.schemaVersion
      : CACHE_SCHEMA_VERSION;
    this._entries = new Map();
  }

  get size() {
    return this._entries.size;
  }

  has(key) {
    return typeof key === 'string' && this._entries.has(key);
  }

  get(key) {
    if (typeof key !== 'string' || !this._entries.has(key)) return undefined;
    const val = this._entries.get(key);
    this._entries.delete(key);
    this._entries.set(key, val);
    return val;
  }

  set(key, value) {
    if (typeof key !== 'string' || key.length === 0) return this;
    const normalized = normalizeEntryValue(value);
    if (!normalized) return this;
    if (this._entries.has(key)) this._entries.delete(key);
    this._entries.set(key, normalized);
    while (this._entries.size > this.maxEntries) {
      const oldestKey = this._entries.keys().next().value;
      this._entries.delete(oldestKey);
    }
    return this;
  }

  delete(key) {
    return this._entries.delete(key);
  }

  clear() {
    this._entries.clear();
  }

  /**
   * Load persisted cache entries from disk. Corrupted, symlinked, or schema-
   * mismatched files degrade cleanly to an empty cold cache without throwing.
   * @param {string} cachePath
   * @returns {{ loaded: boolean, reason: string|null, count: number }}
   */
  load(cachePath) {
    this._entries.clear();
    if (!cachePath || typeof cachePath !== 'string') {
      return { loaded: false, reason: 'invalid cache path', count: 0 };
    }
    const readRes = readRegularFileAtomic(path.resolve(cachePath), MAX_CACHE_BYTES);
    if (!readRes.ok) {
      return { loaded: false, reason: readRes.reason, count: 0 };
    }
    let parsed;
    try {
      parsed = JSON.parse(readRes.content);
    } catch (err) {
      return { loaded: false, reason: `corrupted cache JSON: ${err.message}`, count: 0 };
    }
    if (!parsed || typeof parsed !== 'object' || parsed.schemaVersion !== this.schemaVersion) {
      return { loaded: false, reason: 'cache schema version mismatch', count: 0 };
    }
    if (!Array.isArray(parsed.entries)) {
      return { loaded: false, reason: 'malformed cache entries payload', count: 0 };
    }
    const startIdx = Math.max(0, parsed.entries.length - this.maxEntries);
    for (let i = startIdx; i < parsed.entries.length; i += 1) {
      const pair = parsed.entries[i];
      if (!Array.isArray(pair) || pair.length !== 2) continue;
      const [key, value] = pair;
      if (typeof key !== 'string' || key.length === 0) continue;
      const normalized = normalizeEntryValue(value);
      if (normalized) this._entries.set(key, normalized);
    }
    return { loaded: true, reason: null, count: this._entries.size };
  }

  /**
   * Atomically persist cache entries to disk using temp-file + `renameSync`.
   * @param {string} cachePath
   * @returns {{ saved: boolean, path: string, count: number }}
   */
  save(cachePath) {
    if (!cachePath || typeof cachePath !== 'string') {
      throw new TypeError('cachePath must be a non-empty string');
    }
    const payload = {
      schemaVersion: this.schemaVersion,
      maxEntries: this.maxEntries,
      entries: [...this._entries.entries()],
    };
    const abs = writeTextAtomic(cachePath, JSON.stringify(payload));
    return { saved: true, path: abs, count: this._entries.size };
  }

  static fromFile(cachePath, options = {}) {
    const cache = new ContentHashCache(options);
    cache.load(cachePath);
    return cache;
  }
}

module.exports = {
  ContentHashCache,
  hashFileContent,
  CACHE_SCHEMA_VERSION,
  MAX_ENTRIES,
};
