/**
 * GateTest Cache - Skips re-checking unchanged files.
 * Uses content hashes (SHA-256) to detect changes.
 * Cache is stored in <artifact root>/cache.json (`.gatetest/` by default —
 * see src/core/report-paths.js).
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('./repo-path');
const { resolveMemoryRoot, artifactsDisabled, hasExplicitReportDir, isReadOnlyError, isExistingDirUnwritable } = require('./report-paths');
const crypto = require('crypto');

class GateTestCache {
  constructor(projectRoot) {
    this.projectRoot = projectRoot;
    this.cachePath = path.join(resolveMemoryRoot(projectRoot), 'cache.json');
    this.cache = this._load();
  }

  /**
   * Check if a file has changed since last scan.
   * @returns {boolean} true if file is new or changed, false if unchanged.
   */
  hasChanged(filePath) {
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
    try {
      const content = fs.readFileSync(absPath);
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      const relPath = repoRelative(this.projectRoot, absPath);
      const cached = this.cache.files[relPath];
      return !cached || cached.hash !== hash;
    } catch {
      return true; // File unreadable = treat as changed
    }
  }

  /**
   * Update the cache entry for a file.
   */
  update(filePath) {
    const absPath = path.isAbsolute(filePath) ? filePath : path.join(this.projectRoot, filePath);
    try {
      const content = fs.readFileSync(absPath);
      const hash = crypto.createHash('sha256').update(content).digest('hex');
      const stat = fs.statSync(absPath);
      const relPath = repoRelative(this.projectRoot, absPath);

      this.cache.files[relPath] = {
        hash,
        size: stat.size,
        mtime: stat.mtimeMs,
        lastChecked: Date.now(),
      };
    } catch {
      // error-ok — an unreadable file gets no cache entry and is re-checked next run
    }
  }

  /**
   * Filter a list of files down to only those that have changed.
   */
  filterChanged(filePaths) {
    return filePaths.filter(f => this.hasChanged(f));
  }

  /**
   * Save cache to disk — the artifact root (`report-paths.js`); nothing
   * under --no-artifacts.
   */
  save() {
    if (artifactsDisabled()) return;
    const dir = path.dirname(this.cachePath);
    if (!hasExplicitReportDir() && isExistingDirUnwritable(dir, os.tmpdir())) return;
    try {
      fs.mkdirSync(dir, { recursive: true });
      this.cache.lastSaved = Date.now();
      this.cache.version = '1.0';
      fs.writeFileSync(this.cachePath, JSON.stringify(this.cache, null, 2));
    } catch (err) {
      if (hasExplicitReportDir() || !isReadOnlyError(err)) throw err; // error-ok: default cache write degrades on read-only fs
    }
  }

  /**
   * Clear the cache.
   */
  clear() {
    this.cache = { version: '1.0', files: {}, lastSaved: null };
    // Atomic delete — catch ENOENT instead of pre-checking (avoids
    // TOCTOU where a concurrent process unlinks the file between
    // `existsSync` and `unlinkSync`, crashing this process).
    try {
      fs.unlinkSync(this.cachePath);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  }

  /**
   * Get cache statistics.
   */
  stats() {
    const entries = Object.keys(this.cache.files).length;
    return {
      entries,
      lastSaved: this.cache.lastSaved ? new Date(this.cache.lastSaved).toISOString() : null,
    };
  }

  _load() {
    try {
      if (fs.existsSync(this.cachePath)) {
        return JSON.parse(fs.readFileSync(this.cachePath, 'utf-8'));
      }
    } catch {
      // error-ok — Corrupt cache — start fresh
    }
    return { version: '1.0', files: {}, lastSaved: null };
  }
}

module.exports = { GateTestCache };
